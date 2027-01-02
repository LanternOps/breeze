//go:build windows

package securefs

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ErrNotProtected means that a principal other than SYSTEM, Administrators or
// TrustedInstaller could change a program, its folder or a folder above it.
var ErrNotProtected = errors.New("not protected")

// ErrNotInspected means that a folder was not looked into: it is not on a
// local fixed drive, it could not be read, or the way there leads through a
// link that others could change. Following such a link would let them choose
// which program is found, or make the caller wait for a file or a server of
// their choice.
//
// An error that is neither of the two, nor fs.ErrNotExist, is a failure to
// read the program itself, for example because it is being updated.
var ErrNotInspected = errors.New("not inspected")

const trustedInstallerSID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"

const (
	// replaceRights let their holder move away something that is already in
	// place, directly or by changing its permissions first.
	replaceRights = windows.DELETE | 0x40 /* FILE_DELETE_CHILD */ | windows.WRITE_DAC | windows.WRITE_OWNER |
		windows.GENERIC_WRITE | windows.GENERIC_ALL
	// changeRights also cover changing a file, adding to a folder, and turning
	// either into a link.
	changeRights = replaceRights | windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | windows.FILE_WRITE_ATTRIBUTES

	inspectAccess = windows.READ_CONTROL | windows.FILE_READ_ATTRIBUTES
	nameAccess    = windows.FILE_READ_ATTRIBUTES
	shareAll      = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
)

// maxLinks bounds how many links one path may lead through.
const maxLinks = 8

// Tags of files that only look like links to other programs: their content is
// stored deduplicated or compressed.
const (
	reparseTagDedup = 0x80000013
	reparseTagWOF   = 0x80000017
)

// TrustedExecutable is a checked program that is held open. While it is open
// the file cannot be written, renamed or deleted.
type TrustedExecutable struct {
	// Path is where the file really is, with links resolved. Start this path,
	// not the one that was asked for.
	Path string
	file *os.File
}

// Close releases the file. Call it once the process has started.
func (t *TrustedExecutable) Close() error { return t.file.Close() }

// FindTrustedExecutable looks for the .exe called name in folder and checks it
// with CheckTrustedExecutable. The error is fs.ErrNotExist when there is none.
// In a folder that others can change it only looks whether the name is there,
// and never opens the file for reading.
func FindTrustedExecutable(folder, name string) (string, error) {
	dir, err := walkFolder(folder)
	if err != nil {
		return "", err
	}
	defer dir.close()
	entry, err := dir.step(name, nameAccess, shareAll)
	if err != nil {
		return "", err
	}
	defer func() { _ = entry.Close() }()
	if attributes, _, err := reparse(entry); err != nil {
		return "", err
	} else if attributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return "", fmt.Errorf("%s: is a folder: %w", entry.Name(), fs.ErrNotExist)
	}
	if dir.open != nil {
		return "", dir.open
	}
	path := filepath.Join(folder, name)
	return path, CheckTrustedExecutable(path)
}

// OpenTrustedExecutable opens the .exe at path for a privileged process to
// start. It succeeds only for a file on a local fixed drive that nobody but
// SYSTEM, Administrators and TrustedInstaller owns or can change, in a folder
// for which the same holds, below folders that nobody else can move away.
// Links are followed only where the same principals alone control them, and
// only to a program of the same name.
//
// Other principals may be able to add entries to the folders above: Windows
// lets users create folders in the root of the system drive, and that does not
// let them replace a folder that is already there.
func OpenTrustedExecutable(path string) (*TrustedExecutable, error) {
	path = filepath.Clean(path)
	if !filepath.IsAbs(path) || !strings.EqualFold(filepath.Ext(path), ".exe") {
		return nil, fmt.Errorf("%s: %w: not the full path of an .exe", path, ErrNotProtected)
	}
	name := filepath.Base(path)
	for range maxLinks {
		exe, target, err := openEntry(path)
		if err != nil || exe != nil {
			return exe, err
		}
		if !strings.EqualFold(filepath.Base(target), name) {
			return nil, fmt.Errorf("%s: %w: leads to another program, %s", path, ErrNotProtected, target)
		}
		path = target
	}
	return nil, fmt.Errorf("%s: %w: too many links", path, ErrNotInspected)
}

// openEntry checks and opens the program at path, or returns where it leads
// if it is a link.
func openEntry(path string) (exe *TrustedExecutable, target string, err error) {
	dir, err := walkFolder(filepath.Dir(path))
	if err != nil {
		return nil, "", err
	}
	defer dir.close()
	if dir.open != nil {
		return nil, "", dir.open
	}
	name := filepath.Base(path)
	entry, err := dir.step(name, inspectAccess, shareAll)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = entry.Close() }()
	if err := verifyAccess(entry, changeRights); err != nil {
		return nil, "", err
	}
	link, err := isFileLink(entry)
	if err != nil {
		return nil, "", err
	}
	if link {
		target, err := followLink(entry.Name())
		return nil, target, err
	}
	// Sharing only read keeps the file as it is for as long as it is held.
	f, err := dir.step(name, windows.GENERIC_READ, windows.FILE_SHARE_READ)
	if err != nil {
		return nil, "", err
	}
	if err := verifyAccess(f, changeRights); err != nil {
		_ = f.Close()
		return nil, "", err
	}
	return &TrustedExecutable{Path: f.Name(), file: f}, "", nil
}

// CheckTrustedExecutable is OpenTrustedExecutable without keeping the file
// open. It also checks what a program reads from beside itself when it starts:
// the other programs and libraries in the folder, manifests, and a .local
// folder. These can have weaker permissions than the folder they are in.
func CheckTrustedExecutable(path string) error {
	exe, err := OpenTrustedExecutable(path)
	if err != nil {
		return err
	}
	defer func() { _ = exe.Close() }()
	folder := filepath.Dir(exe.Path)
	entries, err := listFolder(folder)
	if err != nil {
		return err
	}
	dir, err := walkFolder(folder)
	if err != nil {
		return err
	}
	defer dir.close()
	if dir.open != nil {
		return dir.open
	}
	for _, entry := range entries {
		switch strings.ToLower(filepath.Ext(entry.Name())) {
		case ".dll", ".exe", ".manifest", ".config", ".local":
			if err := verifyNeighbour(dir, entry.Name()); err != nil {
				return err
			}
		}
	}
	return nil
}

// listFolder is os.ReadDir without waiting for a program that has locked the
// folder: folder is opened from the one above it, by step.
func listFolder(folder string) ([]os.DirEntry, error) {
	parent, err := walkFolder(filepath.Dir(folder))
	if err != nil {
		return nil, err
	}
	defer parent.close()
	f, err := parent.step(filepath.Base(folder), windows.GENERIC_READ, shareAll)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return f.ReadDir(-1)
}

func verifyNeighbour(dir *walkedFolder, name string) error {
	f, err := dir.step(name, inspectAccess, shareAll)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // removed since the folder was listed
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, tag, err := reparse(f)
	if err != nil {
		return err
	}
	if tag != 0 && tag != reparseTagDedup && tag != reparseTagWOF {
		// The target is checked in its own right if it is in this folder too.
		target, err := followLink(f.Name())
		if err != nil || !strings.EqualFold(filepath.Dir(target), dir.path) {
			return fmt.Errorf("%s: %w: a link that leads out of its folder", f.Name(), ErrNotProtected)
		}
	}
	return verifyAccess(f, changeRights)
}

// TrustedFolder returns where folder really is, if nobody else can change it
// or move it away.
func TrustedFolder(folder string) (string, error) {
	dir, err := walkFolder(folder)
	if err != nil {
		return "", err
	}
	defer dir.close()
	return dir.path, dir.open
}

// walkedFolder is a folder that was reached from its drive root one step at a
// time and is held open.
type walkedFolder struct {
	path string // without links
	file *os.File
	// open is ErrNotProtected if others can change the folder or move it or a
	// folder above it away, and nil otherwise.
	open error
}

func (d *walkedFolder) close() { _ = d.file.Close() }

// walkFolder goes to folder from its drive root. Each step starts from the
// open handle of the one before, so nothing can be swapped in between. Folders
// that others can change are passed through, and noted in open. A link is
// followed only if nobody else can change it or anything above it, and what it
// leads to is then checked from the drive root in the same way.
func walkFolder(folder string) (*walkedFolder, error) {
	folder = filepath.Clean(folder)
	for range maxLinks {
		dir, target, err := walkToLink(folder)
		if err != nil || dir != nil {
			return dir, err
		}
		folder = target
	}
	return nil, fmt.Errorf("%s: %w: too many links", folder, ErrNotInspected)
}

// walkToLink is walkFolder up to the first link. It then returns folder with
// the link replaced by where it leads.
func walkToLink(folder string) (dir *walkedFolder, target string, err error) {
	root := filepath.VolumeName(folder) + `\`
	name, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return nil, "", fmt.Errorf("%s: %w: %w", folder, ErrNotInspected, err)
	}
	kind := uint32(windows.DRIVE_UNKNOWN)
	if len(root) == 3 {
		kind = windows.GetDriveType(name)
	}
	switch kind {
	case windows.DRIVE_FIXED:
	case windows.DRIVE_NO_ROOT_DIR:
		return nil, "", fmt.Errorf("%s: no such drive: %w", folder, fs.ErrNotExist)
	default:
		return nil, "", fmt.Errorf("%s: %w: not on a local fixed drive", folder, ErrNotInspected)
	}
	f, err := openPath(root, inspectAccess)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %w", ErrNotInspected, err)
	}
	dir = &walkedFolder{path: root, file: f}
	rest := []string{}
	if len(folder) > len(root) {
		rest = strings.Split(folder[len(root):], `\`)
	}
	// Deleting a drive root has no effect.
	rights := uint32(replaceRights) &^ windows.DELETE
	if len(rest) == 0 {
		rights = changeRights &^ windows.DELETE
	}
	dir.open = verifyAccess(f, rights)
	if dir.open != nil && !errors.Is(dir.open, ErrNotProtected) {
		dir.close()
		return nil, "", fmt.Errorf("%w: %w", ErrNotInspected, dir.open)
	}
	for i, component := range rest {
		next, link, err := dir.enter(component, i == len(rest)-1)
		dir.close()
		if err != nil {
			return nil, "", err
		}
		if link {
			next.close()
			target, err := followLink(next.path)
			if err != nil {
				return nil, "", err
			}
			return nil, filepath.Join(append([]string{target}, rest[i+1:]...)...), nil
		}
		dir = next
	}
	return dir, "", nil
}

// enter opens the folder called name in d. last says that it is the folder
// the walk is for, to which nobody else may add anything.
func (d *walkedFolder) enter(name string, last bool) (next *walkedFolder, link bool, err error) {
	access := uint32(inspectAccess)
	if d.open != nil {
		access = nameAccess // its permissions no longer matter
	}
	f, err := d.step(name, access, shareAll)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, err
	}
	if err != nil {
		return nil, false, fmt.Errorf("%w: %w", ErrNotInspected, err)
	}
	next = &walkedFolder{path: f.Name(), file: f, open: d.open}
	attributes, tag, err := reparse(f)
	if err != nil {
		next.close()
		return nil, false, fmt.Errorf("%w: %w", ErrNotInspected, err)
	}
	if attributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		next.close()
		return nil, false, fmt.Errorf("%s: not a folder: %w", f.Name(), fs.ErrNotExist)
	}
	link = tag != 0
	if next.open == nil {
		rights := uint32(replaceRights)
		if last || link {
			rights = changeRights // enough to make a link lead elsewhere
		}
		next.open = verifyAccess(f, rights)
	}
	if next.open != nil && (link || !errors.Is(next.open, ErrNotProtected)) {
		next.close()
		return nil, false, fmt.Errorf("%s: %w: %w", f.Name(), ErrNotInspected, plain(next.open))
	}
	return next, link, nil
}

// plain keeps the text of an error but not its kind: a link that others can
// change is ErrNotInspected, not ErrNotProtected.
func plain(err error) error { return errors.New(err.Error()) }

// step opens name in d itself, never what a link of that name leads to. It
// does not wait for another program to give up a lock: a file that is locked
// in that way is busy if it is to be read, and can be inspected all the same.
func (d *walkedFolder) step(name string, access, share uint32) (*os.File, error) {
	path := filepath.Join(d.path, name)
	if err := validWindowsComponent(name); err != nil || name == "." || name == ".." {
		return nil, fmt.Errorf("%s: %w: not a plain name", path, ErrNotInspected)
	}
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, fmt.Errorf("%s: %w: %w", path, ErrNotInspected, err)
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		RootDirectory: windows.Handle(d.file.Fd()),
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE,
	}
	oa.Length = uint32(unsafe.Sizeof(*oa))
	handle := windows.InvalidHandle
	var iosb windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, access|windows.SYNCHRONIZE, oa, &iosb, nil, windows.FILE_ATTRIBUTE_NORMAL,
		share, windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_COMPLETE_IF_OPLOCKED, 0, 0)
	if errors.Is(err, windows.STATUS_OPLOCK_BREAK_IN_PROGRESS) {
		// The file is open, but starting it would wait for the other program.
		if access&windows.GENERIC_READ != 0 {
			_ = windows.CloseHandle(handle)
			return nil, fmt.Errorf("open %s: in use by another program", path)
		}
		err = nil
	}
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, reportAbsence(err))
	}
	return os.NewFile(uintptr(handle), path), nil
}

// reparse returns the attributes of an open file and its reparse tag, 0 for
// one that is neither a link nor anything like it.
func reparse(f *os.File) (attributes, tag uint32, err error) {
	var info struct{ attributes, tag uint32 }
	if err := windows.GetFileInformationByHandleEx(windows.Handle(f.Fd()), windows.FileAttributeTagInfo,
		(*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return 0, 0, fmt.Errorf("%s: read attributes: %w", f.Name(), err)
	}
	if info.attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		return info.attributes, 0, nil
	}
	return info.attributes, info.tag, nil
}

func isFileLink(f *os.File) (bool, error) {
	attributes, tag, err := reparse(f)
	switch {
	case err != nil:
		return false, err
	case attributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0:
		return false, fmt.Errorf("%s: is a folder: %w", f.Name(), fs.ErrNotExist)
	case tag == 0, tag == reparseTagDedup, tag == reparseTagWOF:
		return false, nil
	case tag == windows.IO_REPARSE_TAG_SYMLINK:
		return true, nil
	}
	return false, fmt.Errorf("%s: %w: a kind of file that is not supported, %#x", f.Name(), ErrNotProtected, tag)
}

// followLink returns where path leads. Call it only for a link that nobody
// else can change.
func followLink(path string) (string, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", fmt.Errorf("%s: %w", path, err)
	}
	h, err := windows.CreateFile(name, nameAccess, shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", fmt.Errorf("follow %s: %w", path, err)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	buf := make([]uint16, windows.MAX_LONG_PATH)
	n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", fmt.Errorf("follow %s: %w", path, err)
	}
	if int(n) >= len(buf) {
		return "", fmt.Errorf("follow %s: path is too long", path)
	}
	// A network share keeps a UNC\ prefix and then fails the drive check.
	return strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`), nil
}

func openPath(path string, access uint32) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	h, err := windows.CreateFile(name, access, shareAll, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return os.NewFile(uintptr(h), path), nil
}

// verifyAccess requires a trusted owner, because an owner can always change
// the permissions, and no allow entry that gives anyone else one of rights.
// Deny entries are ignored, and an entry it cannot interpret is refused.
func verifyAccess(f *os.File, rights uint32) error {
	path := f.Name()
	sd, err := windows.GetSecurityInfo(windows.Handle(f.Fd()), windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("%s: read permissions: %w", path, err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("%s: read owner: %w", path, err)
	}
	if !administrative(owner) {
		return fmt.Errorf("%s: %w: owned by %s", path, ErrNotProtected, owner)
	}
	dacl, _, err := sd.DACL()
	if err != nil && !errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		return fmt.Errorf("%s: read permissions: %w", path, err)
	}
	if dacl == nil {
		return fmt.Errorf("%s: %w: everyone has full access", path, ErrNotProtected)
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return fmt.Errorf("%s: read permission entry %d: %w", path, i, err)
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return fmt.Errorf("%s: %w: permission entry type %d is not supported", path, ErrNotProtected, ace.Header.AceType)
		}
		if uint32(ace.Mask)&rights == 0 {
			continue
		}
		if sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)); !administrative(sid) {
			return fmt.Errorf("%s: %w: %s can change it", path, ErrNotProtected, sid)
		}
	}
	return nil
}

func administrative(sid *windows.SID) bool {
	return sid != nil && (sid.IsWellKnown(windows.WinLocalSystemSid) ||
		sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) || sid.String() == trustedInstallerSID)
}
