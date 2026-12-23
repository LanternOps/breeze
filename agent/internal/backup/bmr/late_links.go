package bmr

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// lateLink is a link that carries nothing below its own path, but could
// carry content recorded under another name of it, and may not
// (carrier_owner.go). It comes back when all content is in place, or gives
// way if an entry belonged there.
type lateLink struct {
	dest, target string
	// used is set when the recovery comes to an entry that belongs at the
	// link's place or below it. The entry can still fail: a later recovery
	// must not find the link there.
	used bool
}

// setAside is something that stood at the place of a late link.
type setAside struct{ place, aside string }

// findLateLinks finds the late links by their index in files. It runs before
// the first file, once, and puts no link in place: one that leads through a
// recorded link that is still missing comes late too.
func (r *recoveryLinks) findLateLinks(files []manifestFile) map[int]*lateLink {
	if len(r.madeBy) == 0 {
		return nil
	}
	r.findPending()
	missing := func(place string) error {
		if r.pending[r.key(longNames(place))] != nil {
			return errUsersLink
		}
		return nil
	}
	late := map[int]*lateLink{}
	for i := range files {
		f := &files[i]
		if f.Kind != "symlink" {
			continue
		}
		e, rt, ok := r.place(*f)
		if !ok || rt.mapped {
			continue
		}
		k := r.key(rt.path)
		if certain, possible, _ := r.found.Lookup(e.Group, e.Path); certain || possible || r.verdicts[k] {
			continue // Content belongs there, or the link stands.
		}
		users := slices.Clone(r.madeBy[k])
		if len(r.carriers) > 0 {
			for dir := filepath.Dir(filepath.Clean(rt.path)); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
				if dk := r.key(dir); r.carriers[dk] != nil {
					users = append(users, r.madeBy[dk]...)
				}
			}
		}
		l := &recordedLink{Entry: e, dest: rt.path, target: f.LinkTarget, file: f}
		if len(users) == 0 || r.leadsToFolderOf(l, users, missing) {
			continue
		}
		late[i] = &lateLink{dest: filepath.Clean(rt.path), target: f.LinkTarget}
		r.late = append(r.late, late[i])
	}
	r.pending = nil
	r.placeLateLinks()
	return late
}

// placeLateLinks finds where the late links really belong. Call it again when
// links changed. Another link in such a place would carry content as well,
// and an empty folder refuse a file. The recorded link would replace both, so
// they are set aside. A link that may carry content, or stood there as
// recorded, stays: this is only another name of it. So does everything behind
// a link that is not decided yet.
func (r *recoveryLinks) placeLateLinks() {
	if len(r.late) == 0 {
		return
	}
	r.lateAt = map[string][]*lateLink{}
	folders, undecided := map[string]string{}, map[string]bool{}
	for _, l := range r.late {
		parent := filepath.Dir(l.dest)
		folder, known := folders[parent]
		if !known {
			folder, _ = follow(r.behindCarriers(parent), nil) // As far as it goes.
			undecided[parent] = r.behindCarriers(parent) != parent
			folders[parent] = folder
		}
		place := filepath.Join(folder, filepath.Base(l.dest))
		k := r.key(longNames(place))
		r.lateAt[k] = append(r.lateAt[k], l)
		info, err := os.Lstat(place)
		if err != nil || !isLink(place, info) && (!info.IsDir() || !isEmptyFolder(place)) || r.refused(l.dest) {
			continue
		}
		if undecided[parent] || l.standsAt(place) || r.carriers[k] != nil && r.carriers[k].state != gaveWay {
			continue
		}
		aside, err := integrity.StagingPath(folder)
		if err == nil {
			err = os.Rename(place, aside)
		}
		if err != nil {
			slog.Warn("bmr: could not set aside what stands at the place of a link", "place", place, "error", err.Error())
			continue
		}
		r.aside = append(r.aside, setAside{place, aside})
	}
	r.lastFolder, r.usedFolder = "", "" // Paths can lead elsewhere now.
}

// standsAt reports whether the recorded link is at place, its real place.
func (l *lateLink) standsAt(place string) bool {
	info, err := os.Lstat(place)
	return err == nil && (&recordedLink{dest: place, target: l.target}).stands(info)
}

// behindCarriers returns where path leads when the carriers above it that are
// not decided yet carry.
func (r *recoveryLinks) behindCarriers(path string) string {
	for range maxLinkHops {
		var above *carrier
		for dir := path; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if c := r.carriers[r.key(dir)]; c != nil && c.state == notReached && len(dir) == len(c.dest) {
				above = c
			}
		}
		if above == nil {
			break
		}
		path = filepath.Join(linkDestination(above.dest, above.target), path[len(above.dest):])
	}
	return path
}

// uses takes note that the recovery comes to the entry f.
func (r *recoveryLinks) uses(f manifestFile) {
	if len(r.lateAt) == 0 {
		return
	}
	_, rt, ok := r.place(f)
	if !ok || rt.mapped {
		return
	}
	mark := func(place string) {
		for _, l := range r.lateAt[r.key(longNames(place))] {
			l.used = true
		}
	}
	dest := filepath.Clean(rt.path)
	if parent := filepath.Dir(dest); parent != r.usedParent || r.usedFolder == "" {
		folder, _ := follow(parent, nil)
		r.usedParent, r.usedFolder = parent, folder
		for ; folder != filepath.Dir(folder); folder = filepath.Dir(folder) {
			mark(folder)
		}
	}
	switch f.Kind { // For a file see keepsContent.
	case "dir":
		mark(filepath.Join(r.usedFolder, filepath.Base(dest)))
	case "symlink":
		r.usedFolder = "" // Paths can lead elsewhere after it.
	}
}

// givesWay leaves the late link l of the entry f out if it was used.
func (r *recoveryLinks) givesWay(l *lateLink, f manifestFile) bool {
	if !l.used || l.standsAt(l.dest) {
		return false
	}
	e, _, ok := r.place(f)
	if !ok {
		return false
	}
	e.Kind = linkcontent.Folder
	r.forContent = append(r.forContent, e)
	return true
}

// putBack ends the recovery of the files: what was set aside comes back where
// nothing took its place, also when the recovery stops early.
func (r *recoveryLinks) putBack() {
	for _, a := range r.aside {
		var err error
		if _, statErr := os.Lstat(a.place); os.IsNotExist(statErr) {
			err = os.Rename(a.aside, a.place)
		} else {
			err = os.Remove(a.aside) // A link or an empty folder.
		}
		if err != nil {
			slog.Warn("bmr: could not put back or remove what stood at the place of a link", "place", a.place, "aside", a.aside, "error", err.Error())
		}
	}
	r.aside = nil
}

// isEmptyFolder reports whether the folder at path is known to be empty.
func isEmptyFolder(path string) bool {
	folder, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = folder.Close() }() // Read-only.
	names, err := folder.Readdirnames(1)
	return len(names) == 0 && errors.Is(err, io.EOF)
}
