package bmr

import (
	"fmt"
	"hash/maphash"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// sharedPlaces finds files of the backup that end in one place although they
// were two: a link of this machine can lead somewhere else than on the
// backed-up one. Only the last of them is there, so a warning names them.
type sharedPlaces struct {
	links                  *recoveryLinks // nil if the backup has none
	lastParent, lastFolder string
	seed                   maphash.Seed
	// through maps the places of the files that a link led to, as a hash, to a
	// hash of their content, to save memory. twice has those of two files.
	through map[uint64]uint32
	twice   map[uint64]struct{}
}

func newSharedPlaces(links *recoveryLinks) *sharedPlaces {
	return &sharedPlaces{links: links, seed: maphash.MakeSeed(), through: map[uint64]uint32{}, twice: map[uint64]struct{}{}}
}

// restored takes note of the file f, which is in place now.
func (s *sharedPlaces) restored(f *manifestFile, dest string) {
	dest = filepath.Clean(dest)
	real := s.realPath(dest)
	if real == dest && len(s.through) == 0 {
		return
	}
	place, sum := s.hash(real), s.content(f)
	if other, taken := s.through[place]; taken && other != sum {
		s.twice[place] = struct{}{}
	}
	if real != dest {
		s.through[place] = sum
	}
}

func (s *sharedPlaces) realPath(dest string) string {
	if s.links != nil {
		return s.links.realPath(dest)
	}
	if parent := filepath.Dir(dest); parent != s.lastParent {
		s.lastParent = parent
		s.lastFolder, _ = follow(parent, nil)
	}
	return filepath.Join(s.lastFolder, filepath.Base(dest))
}

func (s *sharedPlaces) hash(place string) uint64 {
	return maphash.String(s.seed, placeKey(place, recoveryNameFold))
}

func (s *sharedPlaces) content(f *manifestFile) uint32 {
	return uint32(maphash.String(s.seed, fmt.Sprint(f.Size, " ", f.Checksum)))
}

// notes describes the files. Call it when the recovery is over.
func (s *sharedPlaces) notes(files []manifestFile, plan *targetPathPlan) []string {
	if len(s.through) == 0 {
		return nil
	}
	each := func(visit func(f *manifestFile, orig, dest string)) {
		for i := range files {
			if f := &files[i]; f.HasContent() {
				if rt, err := plan.resolve(restoreSourcePath(*f)); err == nil && !rt.mapped {
					visit(f, restoreSourcePath(*f), filepath.Clean(rt.path))
				}
			}
		}
	}
	// A file that no link led to is not in through. It came before the others.
	each(func(f *manifestFile, _, dest string) {
		place := s.hash(dest)
		if other, taken := s.through[place]; taken && other != s.content(f) {
			s.twice[place] = struct{}{}
		}
	})
	if len(s.twice) == 0 {
		return nil
	}
	var names linkcontent.Examples
	each(func(_ *manifestFile, orig, dest string) {
		if _, is := s.twice[s.hash(s.realPath(dest))]; is {
			names.Add(orig)
		}
	})
	if names.Count == 0 { // No path leads there any more.
		return nil
	}
	return []string{fmt.Sprintf("%d file(s) of the backup share their place with another one, because a link on this machine leads there. Only the last one is there: %s", names.Count, names)}
}

// carried takes note that something was restored behind the recorded links on
// the way to dest.
func (r *recoveryLinks) carried(dest string) {
	if filepath.Dir(filepath.Clean(dest)) == r.seenParent {
		for _, k := range r.onWay {
			r.carry[k] = struct{}{}
		}
	}
}

// otherLinkStays reports whether another recorded link stands at dest, where
// the recorded link l belongs too, and this recovery restored something behind
// it. That one stays.
func (r *recoveryLinks) otherLinkStays(l *recordedLink) bool {
	place := r.realPath(l.dest)
	if _, ok := r.carry[r.key(longNames(place))]; !ok || l.standsAt(place) {
		return false
	}
	info, err := os.Lstat(place)
	return err == nil && isLink(place, info)
}

// staysOut is otherLinkStays for the entry f, which is left out then.
func (r *recoveryLinks) staysOut(f manifestFile) bool {
	_, rt, ok := r.place(f)
	if !ok || rt.mapped || !r.otherLinkStays(&recordedLink{dest: filepath.Clean(rt.path), target: f.LinkTarget}) {
		return false
	}
	r.leftOutFiles++
	r.staysOutside.Add(restoreSourcePath(f) + " (led to " + f.LinkTarget + ")")
	return true
}
