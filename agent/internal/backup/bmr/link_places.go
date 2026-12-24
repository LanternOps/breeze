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
	known bool // false: find all of them again
	// at has the links by their real place. soon has those behind links that
	// are still to come or to give way, by the place they will have then, and
	// former those that belonged at a place before in this run.
	at, soon, former map[string][]*recordedLink
	folders          []*linkFolder
	way              map[string]*wayPlace
}

// linkFolder is a folder that links are recorded in, as they spell it.
type linkFolder struct {
	path     string
	links    []*recordedLink
	at, soon []string // the keys of the links in linkPlaces
}

// wayPlace is a place on the way to linkFolders: where a link at it leads,
// and which folders lie behind it.
type wayPlace struct {
	leads  string
	behind []*linkFolder
}

// recordedAt returns the recorded links that belong at place, a real place.
func (r *recoveryLinks) recordedAt(place string) []*recordedLink {
	r.knowPlaces()
	return r.places.at[r.key(longNames(place))]
}

// soonAt returns those that belong there when all links are decided.
func (r *recoveryLinks) soonAt(place string) []*recordedLink {
	r.knowPlaces()
	return r.places.soon[r.key(longNames(place))]
}

// belongAt returns all of them, and those that belonged there before.
func (r *recoveryLinks) belongAt(place string) []*recordedLink {
	r.knowPlaces()
	k := r.key(longNames(place))
	return slices.Concat(r.places.at[k], r.places.soon[k], r.places.former[k])
}

func (r *recoveryLinks) knowPlaces() {
	p := &r.places
	if p.known {
		return
	}
	if p.at == nil {
		p.at, p.soon, p.former = map[string][]*recordedLink{}, map[string][]*recordedLink{}, map[string][]*recordedLink{}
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
			f.links = append(f.links, &l)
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
	keys := func(folder string) []string {
		keys := make([]string, len(f.links))
		for i, l := range f.links {
			keys[i] = r.key(longNames(filepath.Join(folder, filepath.Base(l.dest))))
		}
		return keys
	}
	move := func(in map[string][]*recordedLink, from, to []string, moved func(l *recordedLink, from, to string)) {
		for i, l := range f.links {
			var a, b string
			if from != nil {
				a = from[i]
			}
			if to != nil {
				b = to[i]
			}
			if a == b {
				continue
			}
			if a != "" {
				in[a] = slices.DeleteFunc(in[a], func(o *recordedLink) bool { return o == l })
			}
			if b != "" {
				in[b] = append(in[b], l)
			}
			moved(l, a, b)
		}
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
		at := keys(folder)
		move(p.at, f.at, at, func(l *recordedLink, from, to string) {
			if from != "" && !slices.Contains(p.former[from], l) {
				p.former[from] = append(p.former[from], l)
			}
			for _, k := range []string{from, to} {
				if w := p.way[k]; w != nil && from != "" {
					again = append(again, w.behind...)
				}
			}
		})
		f.at = at
	}
	clear(done)
	for _, f = range again {
		if done[f] {
			continue
		}
		done[f] = true
		behind := false
		folder, _ := followOver(f.path, note, func(place string) (string, bool) {
			for _, l := range p.at[r.key(longNames(place))] {
				if r.undecided(l, place) {
					behind = true
					return l.target, true
				}
			}
			return "", false
		})
		var soon []string
		if behind {
			soon = keys(folder)
		}
		move(p.soon, f.soon, soon, func(*recordedLink, string, string) {})
		f.soon = soon
	}
}

// undecided reports whether the recorded link l, which belongs at place, is
// still to come or to give way there.
func (r *recoveryLinks) undecided(l *recordedLink, place string) bool {
	k := r.key(l.dest)
	if c := r.carriers[k]; c != nil {
		return c.state == notReached
	}
	late := r.late[k]
	return late != nil && !late.used && !late.standsAt(place)
}

// linksChanged forgets what was found out about places and links.
func (r *recoveryLinks) linksChanged() {
	r.places.known, r.lastFolder, r.seenFolder = false, "", ""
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
