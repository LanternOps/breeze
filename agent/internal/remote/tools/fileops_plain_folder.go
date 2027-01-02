package tools

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/wire"
)

// PlainFolder is the folder of one file, held open. It was reached from the
// top of the volume one folder at a time, and no part of the way is a link,
// except one of the system's own links at the top (administratorLink).
// Every operation on the file goes through the open folder, so a folder that
// is renamed or replaced afterwards does not change where the operation lands.
type PlainFolder struct {
	root *os.Root
	name string // the file, relative to the open folder
	path string // the file as the caller named it, for messages
	open string // the file by the name the folder was reached with
	verb string
}

// PlainFolderOptions says how the way to the folder is judged.
type PlainFolderOptions struct {
	// Create makes the folders that are missing.
	Create bool
	// AllowCloudFolders accepts a folder that Windows marks as a reparse point
	// but that is not a link: the folder of a cloud service, which holds its
	// own entries. Without it, every reparse point on the way is refused.
	AllowCloudFolders bool
}

// maxLinksOnTheWay ends a way whose links lead in a circle.
const maxLinksOnTheWay = 16

// testHookBeforeFolderOpen, when set by a test, runs after a folder on the way
// was looked at and before it is opened.
var testHookBeforeFolderOpen func(path string)

// testHookBeforeFileOpen is the same for the file.
var testHookBeforeFileOpen func(path string)

// OpenPlainFolder opens the folder of cleanPath.
//
// Each folder is looked at through the open folder above it, then opened, and
// the open folder must be the very one that was looked at (volume and file
// ID). A link that takes its place in between is another object, so it is
// refused as well. The folder that was reached is checked against the
// protected locations by the path the system reports for it.
func OpenPlainFolder(verb, cleanPath string, opts PlainFolderOptions) (*PlainFolder, error) {
	if err := localPathFormError(cleanPath); err != nil {
		return nil, err
	}
	walked := cleanPath
	for links := 0; links <= maxLinksOnTheWay; links++ {
		walked = systemFolderName(walked)
		way, err := walkPlainFolders(walked, opts)
		if err != nil {
			return nil, err
		}
		if way.next != "" {
			walked = way.next
			continue
		}
		if err := checkFolderForContainment(verb, cleanPath, way.root, way.folder, way.name); err != nil {
			_ = way.root.Close()
			return nil, err
		}
		return &PlainFolder{root: way.root, name: way.name, path: cleanPath, open: walked, verb: verb}, nil
	}
	return nil, fmt.Errorf("the folder %s leads through too many links", filepath.Dir(cleanPath))
}

// plainWay is the result of a walk: the open folder of the file, or the path
// to go on with, from the top, after an administrator's link.
type plainWay struct {
	root   *os.Root
	folder string
	name   string
	next   string
}

func walkPlainFolders(path string, opts PlainFolderOptions) (plainWay, error) {
	volume := filepath.VolumeName(path)
	top := volume + string(filepath.Separator)
	parts := strings.Split(strings.TrimPrefix(path[len(volume):], string(filepath.Separator)), string(filepath.Separator))
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || !filepath.IsLocal(part) {
			return plainWay{}, errorCodef(wire.ErrCodeInvalidArgument, "not a path of a file: %s", path)
		}
	}
	root, err := os.OpenRoot(top)
	if err != nil {
		return plainWay{}, err
	}
	at := top
	for i, part := range parts[:len(parts)-1] {
		child := filepath.Join(at, part)
		next, target, err := openPlainChild(root, part, child, opts)
		_ = root.Close()
		if err != nil {
			return plainWay{}, err
		}
		if target != "" {
			if !filepath.IsAbs(target) {
				target = filepath.Join(at, target)
			}
			return plainWay{next: filepath.Join(append([]string{target}, parts[i+1:]...)...)}, nil
		}
		root, at = next, child
	}
	return plainWay{root: root, folder: at, name: parts[len(parts)-1]}, nil
}

// openPlainChild opens the folder name in parent, or returns the target of an
// administrator's link that is in its place.
func openPlainChild(parent *os.Root, name, path string, opts PlainFolderOptions) (*os.Root, string, error) {
	seen, err := parent.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) && opts.Create {
		if mkErr := parent.Mkdir(name, 0o755); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
			return nil, "", fmt.Errorf("cannot create the folder %s: %w", path, mkErr)
		}
		seen, err = parent.Lstat(name)
	}
	if err != nil {
		return nil, "", fmt.Errorf("cannot open the folder %s: %w", path, err)
	}
	if target := administratorLink(parent, name, path, seen); target != "" {
		return nil, target, nil
	}
	if err := plainFolderRefusal(seen, path, opts); err != nil {
		// Refused like any other link, but the person needs another reason.
		if isVolumeMountPoint(path) {
			err = fmt.Errorf("the file is on a volume that is mounted in the folder %s; handle the file on the computer itself", path)
		}
		return nil, "", err
	}
	if testHookBeforeFolderOpen != nil {
		testHookBeforeFolderOpen(path)
	}
	child, err := openFolderNamed(path)
	if err != nil {
		return nil, "", fmt.Errorf("cannot open the folder %s: %w", path, err)
	}
	opened, err := child.Stat(".")
	if err == nil && !os.SameFile(seen, opened) {
		err = fmt.Errorf("the folder %s was replaced during the operation", path)
	}
	if err == nil {
		err = plainFolderRefusal(opened, path, opts)
	}
	if err != nil {
		_ = child.Close()
		return nil, "", err
	}
	return child, "", nil
}

func plainFolderRefusal(info os.FileInfo, path string, opts PlainFolderOptions) error {
	if info.Mode()&os.ModeSymlink != 0 || isFolderLinkEntry(info) || (isReparsePoint(info) && !opts.AllowCloudFolders) {
		return fmt.Errorf("the folder %s is a link to another place", path)
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a folder", path)
	}
	return nil
}

// folderRealPath asks the system where an open folder is. A test may stand for
// a system that does not say.
var folderRealPath = containmentFinalPathOfFile

// checkFolderForContainment applies the deny-list to the entry name in an open
// folder, by the path the system reports for that folder.
func checkFolderForContainment(verb, cleanPath string, root *os.Root, folder, name string) error {
	held, err := root.Stat(".")
	if err != nil {
		return err
	}
	if testHookBeforeFolderOpen != nil {
		testHookBeforeFolderOpen(folder)
	}
	dir, err := openHeld(root, folder)
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	opened, err := dir.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(held, opened) {
		return fmt.Errorf("the folder %s was replaced during the operation", folder)
	}
	final, err := folderRealPath(dir)
	if err != nil {
		if handleCheckMandatory {
			return containmentDeniedf("%s denied: cannot determine where %s resolves: %v", verb, folder, err)
		}
		// The way to the folder has no link left in it.
		final = folder
	}
	if isSensitiveReadPath(filepath.Join(final, name)) {
		return withErrorCode(wire.ErrCodeSensitivePathDenied, containmentDeniedf("%s denied on sensitive path (resolved): %s", verb, cleanPath))
	}
	return nil
}

// Close releases the folder.
func (p *PlainFolder) Close() { _ = p.root.Close() }

// CreateNew creates the file. It fails when anything has that name already, a
// link that leads nowhere included: the file system decides, in one step.
func (p *PlainFolder) CreateNew(perm os.FileMode) (*os.File, error) {
	f, err := p.root.OpenFile(p.name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if errors.Is(err, fs.ErrExist) {
		return nil, p.taken()
	}
	return f, err
}

// taken is the error for a name that something has already.
func (p *PlainFolder) taken() error {
	what := "a file"
	if info, err := p.root.Lstat(p.name); err == nil && info.IsDir() {
		what = "a folder"
	}
	return errorCodef(wire.ErrCodePathExists, "there is already %s at %s", what, p.path)
}

// CheckFree returns an error when anything has the name of the file.
func (p *PlainFolder) CheckFree() error {
	_, err := p.root.Lstat(p.name)
	if err == nil {
		return p.taken()
	}
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// Beside returns another file of the same open folder. Close only the first.
func (p *PlainFolder) Beside(name string) *PlainFolder {
	return &PlainFolder{
		root: p.root, name: name, verb: p.verb,
		path: filepath.Join(filepath.Dir(p.path), name),
		open: filepath.Join(filepath.Dir(p.open), name),
	}
}

// Clear removes what has the name of the file: a file or a link, not a folder.
func (p *PlainFolder) Clear() error {
	info, err := p.root.Lstat(p.name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.IsDir() {
		return p.taken()
	}
	return p.root.Remove(p.name)
}

// AddName gives the file of from, which is the one info describes, the name of
// p as well, in the same open folder. It never replaces: a name that anything
// has already is an error. An error that wraps errors.ErrUnsupported says that
// this volume does not give a file a second name.
func (p *PlainFolder) AddName(from *PlainFolder, info os.FileInfo) error {
	if err := p.root.Link(from.name, p.name); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return p.taken()
		}
		return fmt.Errorf("%w: %w", errors.ErrUnsupported, err)
	}
	if now, err := p.root.Lstat(p.name); err != nil || !os.SameFile(now, info) {
		// Not the file that was meant, so it loses the name again.
		_ = p.root.Remove(p.name)
		return fmt.Errorf("%s was replaced during the operation", from.path)
	}
	return nil
}

// OpenFile opens the file for reading. It must be a file in this folder, not a
// link, a folder or a device, and the open file must be the one that was
// looked at. The caller closes it.
func (p *PlainFolder) OpenFile() (*os.File, os.FileInfo, error) {
	seen, err := p.root.Lstat(p.name)
	if err != nil {
		return nil, nil, err
	}
	// Go calls the file of a cloud service irregular; it is a file all the same.
	if kind := seen.Mode().Type(); kind != 0 && (kind != os.ModeIrregular || isFolderLinkEntry(seen)) {
		return nil, nil, fmt.Errorf("%s is not a file", p.path)
	}
	if testHookBeforeFileOpen != nil {
		testHookBeforeFileOpen(p.open)
	}
	f, err := p.openForReading()
	if err != nil {
		return nil, nil, err
	}
	opened, err := f.Stat()
	if err == nil && !os.SameFile(seen, opened) {
		err = fmt.Errorf("%s was replaced during the operation", p.path)
	}
	if err == nil {
		err = checkOpenedForContainment(p.verb, p.path, f)
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, opened, nil
}

// Remove deletes the file from this folder when it is still the one info
// describes.
func (p *PlainFolder) Remove(info os.FileInfo) error {
	now, err := p.root.Lstat(p.name)
	if err != nil {
		return err
	}
	if !os.SameFile(now, info) {
		return fmt.Errorf("%s was replaced during the operation", p.path)
	}
	return p.root.Remove(p.name)
}
