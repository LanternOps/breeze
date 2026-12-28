package bmr

import (
	"os"
	"path/filepath"
	"slices"
)

// linkPlaces holds where the recorded links really belong. A link that comes
// back can move the places of others, so only what lies behind it is found
// again: a machine can have many links.
type linkPlaces struct {
	known   bool // false: find all of them again
	folders []*linkFolder
	way     map[string]*wayPlace
	// all has the links by every place they were found at in this run. A
	// link that moves on stays in the lists: they can be long.
	all map[string][]*placedLink
}

// placedLink is a recorded link and its real places, as keys of linkPlaces.
type placedLink struct {
	*recordedLink
	// at is where it belongs. soon, if not "", is where it will belong when
	// the links on the way that are still to come are there.
	at, soon string
	// was has the places where it belonged before, and those behind a late
	// link: that one gives way, so nothing behind it gets there. A link that
	// stands there is judged by this record too.
	was []string
	in  []string // its lists in linkPlaces.all
}

// linkFolder is a folder that links are recorded in, as they spell it.
type linkFolder struct {
	path  string
	links []*placedLink
}

// wayPlace is a place on the way to linkFolders: where a link at it leads,
// and which folders lie behind it.
type wayPlace struct {
	leads  string
	behind []*linkFolder
}

// recordedAt returns the recorded links that belong at place, a real place.
func (r *recoveryLinks) recordedAt(place string) []*recordedLink {
	return r.linksOf(place, func(l *placedLink, k string) bool { return l.at == k })
}

// soonAt returns those that belong there when all links are decided.
func (r *recoveryLinks) soonAt(place string) []*recordedLink {
	return r.linksOf(place, func(l *placedLink, k string) bool { return l.soon == k })
}

// belongAt returns all of them, and those with a record for the place that
// they do not get to, or left.
func (r *recoveryLinks) belongAt(place string) []*recordedLink {
	return r.linksOf(place, func(l *placedLink, k string) bool {
		return l.at == k || l.soon == k || slices.Contains(l.was, k)
	})
}

func (r *recoveryLinks) linksOf(place string, is func(l *placedLink, k string) bool) (links []*recordedLink) {
	r.knowPlaces()
	k := r.key(longNames(place))
	for _, l := range r.places.all[k] {
		if is(l, k) {
			links = append(links, l.recordedLink)
		}
	}
	return links
}

func (r *recoveryLinks) knowPlaces() {
	p := &r.places
	if p.known {
		return
	}
	if p.all == nil {
		p.all = map[string][]*placedLink{}
		folders := map[string]*linkFolder{}
		_ = r.each(func(l recordedLink) error {
			if l.mapped {
				return nil
			}
			path := filepath.Dir(filepath.Clean(l.dest))
			f := folders[path]
			if f == nil {
				f = &linkFolder{path: path}
				folders[path], p.folders = f, append(p.folders, f)
			}
			f.links = append(f.links, &placedLink{recordedLink: &l})
			return nil
		})
	}
	p.known, p.way = true, map[string]*wayPlace{}
	r.findPlaces(p.folders)
}

// findPlaces finds the places of the links in the given folders.
func (r *recoveryLinks) findPlaces(folders []*linkFolder) {
	p := &r.places
	var f *linkFolder
	note := func(place string) error {
		k := r.key(longNames(place))
		w := p.way[k]
		if w == nil {
			w = &wayPlace{}
			w.leads, _ = os.Readlink(place)
			p.way[k] = w
		}
		if n := len(w.behind); n == 0 || w.behind[n-1] != f {
			w.behind = append(w.behind, f)
		}
		return nil
	}
	add := func(l *placedLink, folder string) string {
		k := r.key(longNames(filepath.Join(folder, filepath.Base(l.dest))))
		if !slices.Contains(l.in, k) {
			l.in, p.all[k] = append(l.in, k), append(p.all[k], l)
		}
		return k
	}
	// Where a link belongs can depend on the places of others, but only for
	// soon. So that comes last, also for the folders behind a link that moved.
	again, done := slices.Clone(folders), map[*linkFolder]bool{}
	for _, f = range folders {
		if done[f] {
			continue
		}
		done[f] = true
		folder, _ := follow(f.path, note) // As far as it goes.
		for _, l := range f.links {
			from := l.at
			if l.at = add(l, folder); from == "" || from == l.at {
				continue
			}
			l.wasAt(from)
			for _, k := range []string{from, l.at} {
				if w := p.way[k]; w != nil {
					again = append(again, w.behind...)
				}
			}
		}
	}
	clear(done)
	for _, f = range again {
		if done[f] {
			continue
		}
		done[f] = true
		behind, late := false, false
		folder, _ := followOver(f.path, note, func(place string) (string, bool) {
			for _, l := range r.recordedAt(place) {
				if is, comesLate := r.undecided(l, place); is {
					behind, late = true, late || comesLate
					return l.target, true
				}
			}
			return "", false
		})
		for _, l := range f.links {
			l.soon = ""
			if behind {
				if k := add(l, folder); late {
					l.wasAt(k)
				} else {
					l.soon = k
				}
			}
		}
	}
}

func (l *placedLink) wasAt(k string) {
	if !slices.Contains(l.was, k) {
		l.was = append(l.was, k)
	}
}

// undecided reports whether the recorded link l, which belongs at place, is
// still to come there, or to give way. One that comes late gives way if
// anything belongs behind it.
func (r *recoveryLinks) undecided(l *recordedLink, place string) (is, late bool) {
	k := r.key(l.dest)
	if c := r.carriers[k]; c != nil {
		return c.state == notReached, false
	}
	if l.standsAt(place) {
		return false, false
	}
	certain, possible, _ := r.found.Lookup(l.Group, l.Path)
	return !certain && !possible, r.late[k] != nil
}

// linksChanged forgets what was found out about places and links.
func (r *recoveryLinks) linksChanged() {
	r.places.known, r.lastFolder, r.seenFolder, r.usedParent = false, "", "", ""
	r.empty.entered = ""
	r.followed = map[string]bool{}
}

// linkPut is linksChanged for one link that was put at dest, or gave way.
func (r *recoveryLinks) linkPut(dest string, gaveWay bool) {
	known := r.places.known
	r.linksChanged()
	if r.places.known = known; !known {
		return
	}
	place := r.realPath(dest)
	leads, _ := os.Readlink(place)
	if w := r.places.way[r.key(longNames(place))]; w != nil && (gaveWay || leads != w.leads) {
		folders := w.behind
		w.leads, w.behind = leads, nil
		r.findPlaces(folders)
	}
}
