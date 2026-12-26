package bmr

import (
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// A link can lead to the mount folder of a volume that is not mounted. The
// folder is there, but empty, and what goes through the link ends on the disk
// that holds the folder. Mounting the volume later hides it. An empty folder
// can be right too, so the recovery goes on and only names it.

// emptyFolders holds what the recovery knows about the folders that links lead
// to. All paths are real ones, and the keys those of recoveryLinks.key.
type emptyFolders struct {
	// judged has the places of the links that something was to go through, with
	// what each led to then.
	judged map[string]linkedFolder
	// made has the folders that the recovery created. Those below them are not
	// listed.
	made map[string]struct{}
	// entered is the folder that enter was called for last.
	entered string
}

// linkedFolder is the folder that a link leads to, as it was before anything
// went through the link.
type linkedFolder struct {
	path string
	was  folderState
}

type folderState byte

const (
	ordinary folderState = iota // it has content, or a volume is mounted there
	empty
	missing // it is created for the link then
	made    // the recovery had created it already
)

// Vars for tests.
var (
	volumeRootFn  = isVolumeRoot
	emptyFolderFn = isEmptyFolder
)

func isEmptyFolder(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }() // Read-only.
	names, err := f.Readdirnames(1)
	return len(names) == 0 && errors.Is(err, io.EOF)
}

// enter is called before anything is written in the folder dir. It judges the
// recorded links on the way there that nothing went through yet.
func (r *recoveryLinks) enter(dir string) {
	if dir == r.empty.entered {
		return
	}
	_, _ = follow(dir, func(place string) error { // As far as it goes.
		if info, err := os.Lstat(place); err != nil || !isLink(place, info) {
			return nil // First: a long name is a question to the disk.
		}
		k := r.key(longNames(place))
		if _, done := r.empty.judged[k]; done {
			return nil
		}
		if !slices.ContainsFunc(r.recordedAt(place), func(l *recordedLink) bool { return l.standsAt(place) }) {
			return nil
		}
		folder, err := follow(place, nil)
		if err != nil {
			return nil
		}
		info, err := os.Stat(folder)
		if err != nil && !os.IsNotExist(err) || err == nil && !info.IsDir() {
			return nil
		}
		to := linkedFolder{path: longNames(folder)}
		switch {
		case err != nil:
			to.was = missing
		case r.madeHere(to.path):
			to.was = made
		case emptyFolderFn(to.path) && !volumeRootFn(to.path):
			to.was = empty
		}
		if r.empty.judged == nil {
			r.empty.judged = map[string]linkedFolder{}
		}
		r.empty.judged[k] = to
		return nil
	})
	r.empty.entered = dir
}

// enterFor is enter for the entry f.
func (r *recoveryLinks) enterFor(f manifestFile) {
	if _, rt, ok := r.place(f); ok && !rt.mapped {
		r.enter(filepath.Dir(filepath.Clean(rt.path)))
	}
}

// mkdirAll is mkdirAllFn that takes note of the folders it creates.
func (r *recoveryLinks) mkdirAll(dir string) error {
	first := r.firstMissing(dir)
	err := mkdirAllFn(dir, 0o750)
	r.noteMade(first)
	return err
}

// firstMissing returns the topmost folder that is created with dir, or "".
func (r *recoveryLinks) firstMissing(dir string) string {
	if r == nil {
		return ""
	}
	if _, err := os.Stat(dir); err == nil {
		return ""
	}
	first := ""
	for place, _ := follow(dir, nil); place != filepath.Dir(place); place = filepath.Dir(place) {
		if _, err := os.Lstat(place); !os.IsNotExist(err) {
			break
		}
		first = place
	}
	return first
}

// noteMade takes note of what firstMissing returned if it is there now.
func (r *recoveryLinks) noteMade(folder string) {
	if folder == "" || r.madeHere(folder) {
		return
	}
	if _, err := os.Lstat(folder); err != nil {
		return
	}
	if r.empty.made == nil {
		r.empty.made = map[string]struct{}{}
	}
	r.empty.made[r.key(longNames(folder))] = struct{}{}
}

// madeHere reports whether this recovery created the folder, a real path with
// long names.
func (r *recoveryLinks) madeHere(folder string) bool {
	if len(r.empty.made) == 0 {
		return false
	}
	for ; ; folder = filepath.Dir(folder) {
		if _, made := r.empty.made[r.key(folder)]; made {
			return true
		}
		if folder == filepath.Dir(folder) {
			return false
		}
	}
}

// createdFor takes note of a folder that was created because a link leads there.
func (r *recoveryLinks) createdFor(folder string) {
	k := r.key(longNames(folder))
	if _, known := r.createdKeys[k]; known {
		return
	}
	if r.createdKeys == nil {
		r.createdKeys = map[string]struct{}{}
	}
	r.createdKeys[k] = struct{}{}
	r.createdFolders.Add(folder)
}

// foldersBehindLinks returns the folders that were empty before content of this
// recovery went into them through a link. Those that were missing then are added
// to createdFolders if they are not there yet: the folder of a late link, or of
// an entry without its content, can have been created first. Call it when the
// recovery is over.
func (r *recoveryLinks) foldersBehindLinks() (wereEmpty linkcontent.Examples) {
	// One folder can have several links. It is named if one was used, and the
	// first of them tells how it was.
	was := map[string]folderState{}
	for _, to := range r.empty.judged {
		if to.was == empty || to.was == missing {
			was[r.key(to.path)] = to.was
		}
	}
	type candidate struct {
		linkedFolder
		info        os.FileInfo
		placeholder bool
	}
	used := map[string]*candidate{}
	for place, to := range r.empty.judged {
		k := r.key(to.path)
		if state, known := was[k]; known {
			to.was = state
		}
		if _, carried := r.carry[place]; !carried || to.was == ordinary || used[k] != nil {
			continue
		}
		if info, err := statFn(to.path); err == nil {
			used[k] = &candidate{linkedFolder: to, info: info}
		}
	}
	// A folder that the backup holds itself is no mount folder that it missed.
	// The entry of an excluded one says nothing about its content.
	for i := 0; i < len(r.files) && len(used) > 0; i++ {
		f := &r.files[i]
		if f.Kind != "dir" {
			continue
		}
		_, rt, placed := r.place(*f)
		if !placed {
			continue
		}
		info, err := os.Lstat(rt.path)
		if err != nil || !info.IsDir() {
			continue
		}
		maps.DeleteFunc(used, func(_ string, c *candidate) bool {
			same := os.SameFile(info, c.info)
			c.placeholder = c.placeholder || same && f.Placeholder
			return same && !f.Placeholder
		})
	}
	for _, k := range slices.Sorted(maps.Keys(used)) {
		switch c := used[k]; {
		case c.was == empty:
			wereEmpty.Add(c.path)
		case c.was == missing, c.placeholder:
			r.createdFor(c.path)
		}
	}
	return wereEmpty
}
