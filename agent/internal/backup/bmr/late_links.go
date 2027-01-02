package bmr

import (
	"log/slog"
	"maps"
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
	recordedLink
	// used is set when the recovery comes to an entry that belongs at the
	// link's place or below it. The entry can still fail: a later recovery
	// must not find the link there.
	used bool
}

// setAside is another link that stood at the place of a late link.
type setAside struct{ place, aside string }

// findLateLinks finds the late links by their index in files. It runs before
// the first file, once. One that leads through a recorded link that is still
// missing comes late too.
func (r *recoveryLinks) findLateLinks(files []manifestFile) map[int]*lateLink {
	r.knowPlaces() // As they are before the first link changes.
	if len(r.makers) == 0 {
		return nil
	}
	var missing func(place string) error
	missing = func(place string) error {
		if r.missingAt(place) != nil {
			return errUsersLink
		}
		return r.pass(place, missing)
	}
	late := map[int]*lateLink{}
	r.late = map[string]*lateLink{}
	for i := range files {
		f := &files[i]
		if f.Kind != "symlink" {
			continue
		}
		e, rt, ok := r.place(*f)
		if !ok || rt.mapped {
			continue
		}
		if certain, possible, _ := r.found.Lookup(e.Group, e.Path); certain || possible {
			continue // Content belongs there.
		}
		users := r.users(rt.path)
		l := &lateLink{recordedLink: recordedLink{dest: filepath.Clean(rt.path), target: f.LinkTarget}}
		if len(users) == 0 || l.standsAt(r.realPath(l.dest)) || r.leadsHome(l.dest, l.target, users, missing) {
			continue
		}
		k := r.key(l.dest)
		if r.late[k] == nil { // It can be recorded again.
			r.late[k] = l
		}
		late[i] = r.late[k]
	}
	r.placeLateLinks()
	return late
}

// placeLateLinks makes the places of the late links free, in their folders. Call it again when
// links changed. Another link in such a place would carry content as well, and
// the recorded link would replace it, so it is set aside. A link that may
// carry content, or stood there as recorded, stays: this is only another name
// of it. So does everything behind a link that content may not pass.
func (r *recoveryLinks) placeLateLinks() {
	for _, k := range slices.Sorted(maps.Keys(r.late)) {
		l := r.late[k]
		if r.blocked(l.dest, false) != "" {
			continue // Nothing may change there.
		}
		place := r.realPath(l.dest)
		folder := filepath.Dir(place)
		up := folder
		for up != filepath.Dir(up) && len(r.belongAt(up)) == 0 {
			up = filepath.Dir(up)
		}
		if up == filepath.Dir(up) && !r.refused(l.dest) {
			// No link belongs on the way, so the folder can be there early:
			// content can come to it through a link before the late one does.
			// An error shows when an entry is written.
			r.enter(filepath.Dir(l.dest))
			_ = r.mkdirAll(folder)
		}
		info, err := os.Lstat(place)
		c := r.carriers[r.key(longNames(place))]
		if err != nil || !isLink(place, info) || r.refused(l.dest) || l.standsAt(place) || r.otherLinkStays(&l.recordedLink) || c != nil && c.state != gaveWay {
			continue
		}
		aside, err := integrity.StagingPath(filepath.Dir(place))
		if err == nil {
			err = os.Rename(place, aside)
		}
		if err != nil {
			slog.Warn("bmr: could not set aside what stands at the place of a link", "place", place, "error", err.Error())
			continue
		}
		r.aside = append(r.aside, setAside{place, aside})
	}
	r.linksChanged()
}

// standsAt reports whether the recorded link is at place, its real place.
func (l *recordedLink) standsAt(place string) bool {
	info, err := os.Lstat(place)
	return err == nil && (&recordedLink{dest: place, target: l.target}).stands(info)
}

// uses takes note that the recovery comes to the entry f.
func (r *recoveryLinks) uses(f manifestFile) {
	if len(r.late) == 0 {
		return
	}
	_, rt, ok := r.place(f)
	if !ok || rt.mapped {
		return
	}
	mark := func(place string) (known bool) {
		for _, l := range slices.Concat(r.recordedAt(place), r.soonAt(place)) {
			if late := r.late[r.key(l.dest)]; late != nil {
				late.used, known = true, true
			}
		}
		return known
	}
	dest := filepath.Clean(rt.path)
	parent := filepath.Dir(dest)
	r.look(parent)
	if parent != r.usedParent {
		r.usedParent = parent
		givesWay := false
		for folder := r.seenFolder; folder != filepath.Dir(folder); folder = filepath.Dir(folder) {
			givesWay = mark(folder) || givesWay
		}
		if givesWay && r.barrier == "" && !r.refused(dest) {
			// The link becomes a folder. The path of the entry can lead there
			// through another link, and no folder can be created through one
			// that leads nowhere. An error shows when the entry is written.
			r.enter(parent)
			_ = r.mkdirAll(r.seenFolder)
		}
	}
	name := filepath.Base(dest)
	place := filepath.Join(r.seenFolder, name)
	switch _, named := r.linkNames[anySpelling(name)]; {
	case f.Kind == "symlink":
	case named && mark(place) && f.Kind != "dir":
		// The link would replace an empty folder, so the file does. A folder
		// with content cannot be removed, and refuses the file.
		if info, err := os.Lstat(place); err == nil && info.IsDir() {
			_ = os.Remove(place)
		}
	}
}

// givesWay leaves the late link l of the entry f out if it was used.
func (r *recoveryLinks) givesWay(l *lateLink, f manifestFile) bool {
	if !l.used || l.standsAt(r.realPath(l.dest)) {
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
			err = os.Remove(a.aside)
		}
		if err != nil {
			slog.Warn("bmr: could not put back or remove what stood at the place of a link", "place", a.place, "aside", a.aside, "error", err.Error())
		}
	}
	r.aside = nil
}
