package bmr

import (
	"errors"
	"fmt"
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
	// the folder each leads to if that was empty then, or "".
	judged map[string]string
	// made has the folders that the recovery created. Those below them are not
	// listed.
	made map[string]struct{}
	// entered is the folder that enter was called for last.
	entered string
}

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
		k := r.key(longNames(place))
		if _, done := r.empty.judged[k]; done {
			return nil
		}
		if info, err := os.Lstat(place); err != nil || !isLink(place, info) {
			return nil
		}
		if !slices.ContainsFunc(r.recordedAt(place), func(l *recordedLink) bool { return l.standsAt(place) }) {
			return nil
		}
		folder, err := follow(place, nil)
		if err != nil {
			return nil
		}
		if info, err := os.Stat(folder); err != nil || !info.IsDir() {
			return nil // If it is still to be created, it counts as created.
		}
		folder = longNames(folder)
		if r.empty.judged == nil {
			r.empty.judged = map[string]string{}
		}
		r.empty.judged[k] = ""
		if !r.madeHere(folder) && emptyFolderFn(folder) && !volumeRootFn(folder) {
			r.empty.judged[k] = folder
		}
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
	if r == nil {
		return mkdirAllFn(dir, 0o750)
	}
	first := ""
	if _, err := os.Stat(dir); err != nil {
		place, _ := follow(dir, nil)
		for ; place != filepath.Dir(place); place = filepath.Dir(place) {
			if _, err := os.Lstat(place); !os.IsNotExist(err) {
				break
			}
			first = place
		}
	}
	err := mkdirAllFn(dir, 0o750)
	if first != "" {
		first = longNames(first)
		if _, statErr := os.Lstat(first); statErr == nil && !r.madeHere(first) {
			if r.empty.made == nil {
				r.empty.made = map[string]struct{}{}
			}
			r.empty.made[r.key(first)] = struct{}{}
		}
	}
	return err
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

// emptyNote names the folders that were empty before content of this recovery
// went into them through a link. Call it when the recovery is over.
func (r *recoveryLinks) emptyNote() (note string, ok bool) {
	folders := map[string]string{}
	for place, folder := range r.empty.judged {
		if _, used := r.carry[place]; used && folder != "" {
			folders[r.key(folder)] = folder
		}
	}
	if len(folders) == 0 {
		return "", false
	}
	// A folder that the backup holds itself is no mount folder that it missed.
	for i := range r.files {
		if r.files[i].Kind != "dir" {
			continue
		}
		_, rt, placed := r.place(r.files[i])
		if !placed {
			continue
		}
		info, err := os.Lstat(rt.path)
		if err != nil || !info.IsDir() {
			continue
		}
		maps.DeleteFunc(folders, func(_, folder string) bool {
			same, err := os.Stat(folder)
			return err == nil && os.SameFile(info, same)
		})
	}
	var names linkcontent.Examples
	for _, k := range slices.Sorted(maps.Keys(folders)) {
		names.Add(folders[k])
	}
	if names.Count == 0 {
		return "", false
	}
	return fmt.Sprintf("%d folder(s) that links lead to were empty, and the content behind the links went into them: %s. If a volume belongs there, it was not mounted: empty the folder, mount the volume and run the recovery again", names.Count, names), true
}
