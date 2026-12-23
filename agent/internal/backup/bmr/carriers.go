package bmr

import (
	"errors"
	"fmt"
	"iter"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// carrier is a link that a recovery in place restores before the content
// below its path, which then goes through it to where it came from.
//
// The entries are taken in layers: first those below no carrier, then the
// links that belong to them, then the content below one carrier, and so on.
// Neither the order of the entries in the snapshot nor what stood on the
// machine changes the result.
//
// A link gives way to an ordinary folder only if it can never carry: it
// loops, leads to a file, cannot be put at its path, or is not the system's
// and leads to what is not its owner's (carrier_owner.go). If only its folder
// is missing and cannot be created, a volume may be away. Then the link
// stays, and its content fails and is reported. A folder in its place would
// hide what the volume holds.
type carrier struct {
	recordedLink
	// spelling is the path of the link as the content below it spells it.
	spelling string
	state    carrierState
	never    bool // it loops, or leads to a file or through a link that carries nothing
}

type carrierState byte

const (
	notReached carrierState = iota
	carries                 // the link stands, and the content goes through it
	gaveWay                 // the content goes into an ordinary folder
)

// entries yields the files to recover, without the links left out. A link
// that only the target volume can decide about comes last, when its content
// is in place, and so does one that may not carry content (lateLink): content
// can be recorded under another name of its path. The others keep their turn:
// such content can lead through them.
func (r *recoveryLinks) entries(files []manifestFile) iter.Seq[manifestFile] {
	return func(yield func(manifestFile) bool) {
		if r == nil {
			for _, f := range files {
				if !yield(f) {
					return
				}
			}
			return
		}
		var undecided, later []int
		offer := func(i int) bool {
			f := files[i]
			r.uses(f)
			if f.Kind == "symlink" {
				certain, possible := r.lookup(f)
				if possible {
					undecided = append(undecided, i)
					return true
				}
				if certain && r.leftOut(f) {
					return true
				}
				if r.keepsContent(f) {
					r.leftOutFiles++
					return true
				}
			}
			return yield(f)
		}
		// byLayer holds the entries below carriers, and links the carriers,
		// by how many carriers stand above them.
		var byLayer [][]int
		links := make([][]int, 1)
		depth := r.depths()
		late := r.findLateLinks(files)
		defer r.putBack()
		for i, f := range files {
			if late[i] != nil {
				later = append(later, i)
				continue
			}
			layer, link := depth(f)
			for len(links) <= layer {
				links, byLayer = append(links, nil), append(byLayer, nil)
			}
			switch {
			case link:
				links[layer] = append(links[layer], i)
			case layer > 0:
				byLayer[layer-1] = append(byLayer[layer-1], i)
			case !offer(i):
				return
			}
		}
		if len(r.carriers) > 0 {
			for layer := 0; ; layer++ {
				last := r.raise(layer)
				r.placeLateLinks()
				if layer < len(links) {
					for _, i := range links[layer] {
						r.uses(files[i])
						_, rt, _ := r.place(files[i])
						if r.carriers[r.key(rt.path)].state == gaveWay {
							r.leftOutFiles++
						} else if !yield(files[i]) { // It stands: this counts it.
							return
						}
					}
				}
				if layer < len(byLayer) {
					for _, i := range byLayer[layer] {
						if !offer(i) {
							return
						}
					}
				}
				if last {
					break
				}
			}
		}
		for _, i := range slices.Concat(undecided, later) {
			r.uses(files[i])
		}
		for _, i := range undecided {
			if r.leftOut(files[i]) || r.keepsContent(files[i]) {
				r.leftOutFiles++
				continue
			}
			if !yield(files[i]) {
				return
			}
		}
		for _, i := range later {
			if r.keepsContent(files[i]) || r.givesWay(late[i], files[i]) {
				r.leftOutFiles++
			} else if !yield(files[i]) {
				return
			}
		}
	}
}

// depths returns a function that tells how many carriers stand above an
// entry, and whether it is a carrier itself. Mapped entries are below none.
func (r *recoveryLinks) depths() func(f manifestFile) (int, bool) {
	lastParent, lastDepth := "", 0
	return func(f manifestFile) (int, bool) {
		if len(r.carriers) == 0 {
			return 0, false
		}
		_, rt, ok := r.place(f)
		if !ok || rt.mapped {
			return 0, false
		}
		if parent := filepath.Dir(filepath.Clean(rt.path)); parent != lastParent {
			lastParent, lastDepth = parent, r.depth(rt.path)
		}
		return lastDepth, f.Kind == "symlink" && r.carriers[r.key(rt.path)] != nil
	}
}

// depth is the number of carriers above path.
func (r *recoveryLinks) depth(path string) int {
	n := 0
	for dir := filepath.Dir(filepath.Clean(path)); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if r.carriers[r.key(dir)] != nil {
			n++
		}
	}
	return n
}

// raise puts the carriers of a layer in place and decides which of them
// carry. last is true when no carrier lies deeper.
func (r *recoveryLinks) raise(layer int) (last bool) {
	last = true
	r.pending = nil
	var standing []*carrier
	for _, k := range slices.Sorted(maps.Keys(r.carriers)) {
		c := r.carriers[k]
		switch n := r.depth(c.dest); {
		case n > layer:
			last = false
		case n < layer:
		case r.refused(c.dest):
			c.state = carries // The link and its content are refused in their turn.
		case !r.mayCarry(&c.recordedLink):
			// Like the link, the folder takes the place of a file.
			if info, err := os.Lstat(c.dest); err == nil && info.Mode().IsRegular() {
				if _, restored := r.restoredAt(c.dest); !restored {
					_ = os.Remove(c.dest)
				}
			}
			r.giveWay(c)
		case r.create(&c.recordedLink) != nil:
			r.giveWay(c)
		case !c.meetsContent():
			c.state = carries // Another name on this volume.
		default:
			standing = append(standing, c)
		}
	}
	slices.SortFunc(standing, func(a, b *carrier) int { return strings.Compare(a.dest, b.dest) })
	for len(standing) > 0 {
		// One link can lead through another, which must reach its folder
		// first.
		for progress := true; progress; {
			progress = false
			standing = slices.DeleteFunc(standing, func(c *carrier) bool {
				if c.never = false; !r.leadsToFolder(c) {
					return false
				}
				c.state, progress = carries, true
				return true
			})
		}
		// A link that gives way becomes a folder, which another can lead to.
		before := len(standing)
		standing = slices.DeleteFunc(standing, func(c *carrier) bool {
			if c.never {
				r.giveWay(c)
			}
			return c.never
		})
		if len(standing) == before {
			break
		}
	}
	for _, c := range standing {
		c.state = carries
	}
	return last
}

// refused reports whether the ordinary path refuses every entry at dest, so
// that nothing there may change.
func (r *recoveryLinks) refused(dest string) bool {
	if recoverHostGOOS == "windows" && windowsRestorePathError(dest) != nil {
		return true
	}
	_, wrong := r.wrongLink(dest, "symlink", false)
	return wrong
}

// create puts the link at its path: over another link, a file or an empty
// folder, never over a folder with content. A link that is there already is
// not touched. The backup holds content behind the link, so it leads to a
// folder, also when that is missing now.
func (r *recoveryLinks) create(l *recordedLink) error {
	if _, restored := r.restoredAt(l.dest); restored {
		return errors.New("something this recovery restored stands there")
	}
	defer func() { r.lastFolder = "" }() // Paths can lead elsewhere now.
	info, err := os.Lstat(l.dest)
	if err == nil && l.stands(info) {
		return nil
	}
	if err == nil && info.Mode()&os.ModeIrregular != 0 && !isLink(l.dest, info) {
		return errors.New("a volume or another special folder stands there")
	}
	if l.junction == nil {
		return recreateSymlink(l.target, l.dest, linkToFolder)
	}
	if err == nil && (info.IsDir() || isLink(l.dest, info)) {
		if err := os.Remove(l.dest); err != nil {
			return err
		}
	}
	a := l.junction
	_, err = installJunctionFn(a.base, a.relative, a.target, a.winAttrs)
	return err
}

// stands reports whether the recorded link is already there.
func (l *recordedLink) stands(info os.FileInfo) bool {
	leads, err := os.Readlink(l.dest)
	return err == nil && isLink(l.dest, info) && sameHostPath(linkDestination(l.dest, leads), linkDestination(l.dest, l.target))
}

// meetsContent reports whether the content below the link's path, as it is
// spelled, lies below the link that stands now.
func (c *carrier) meetsContent() bool {
	if c.spelling == filepath.Clean(c.dest) {
		return true
	}
	a, err := os.Lstat(c.spelling)
	if err != nil {
		return false
	}
	b, err := os.Lstat(c.dest)
	return err == nil && os.SameFile(a, b)
}

// giveWay leaves the place to a folder. A link that leads nowhere would
// refuse the content.
func (r *recoveryLinks) giveWay(c *carrier) {
	c.state = gaveWay
	_ = r.found.GiveWay(c.Group, c.Path, linkcontent.Folder) // The index is in memory: no error.
	if info, err := os.Lstat(c.dest); err == nil && isLink(c.dest, info) {
		// If it cannot be removed, the content is refused or fails there.
		_ = os.Remove(c.dest)
	}
	// The folder stands from now on: the same link, recorded under another
	// name, must not come back in its place.
	if mkdirAllFn(c.dest, 0o750) == nil {
		r.lastFolder = "" // Paths can lead elsewhere now.
		r.keep(c.dest)
	}
}

// leadsToFolder reports whether the link leads to a folder, and creates the
// folder if only that is missing. It sets c.never when the link can never
// lead to one.
func (r *recoveryLinks) leadsToFolder(c *carrier) bool {
	place, followErr := follow(c.dest, r.putLinkAt)
	if errors.Is(followErr, errUsersLink) {
		c.never = true
		return false
	}
	info, err := statFn(c.dest)
	if err != nil && followErr == nil {
		// Windows opens no folder through a link of the wrong kind.
		info, err = statFn(place)
	}
	if err != nil {
		switch {
		case errors.Is(followErr, errLinkLoop):
			c.never = true
			return false
		case followErr != nil,
			recoverHostGOOS == "windows" && windowsRestorePathError(place) != nil,
			mkdirAllFn(place, 0o750) != nil:
			return false
		}
		if info, err = statFn(place); err != nil {
			return false
		}
		r.createdFolders.Add(place)
	}
	if !info.IsDir() {
		c.never = true
		return false
	}
	return c.junction != nil || linkOpensFolder(c.dest) || c.remake() == nil
}

// remake creates a symlink of the machine anew that leads to a folder but is
// a link to a file: Windows fixes the kind at its creation. The old one stays
// until the new one is there.
func (l *recordedLink) remake() error {
	aside, err := integrity.StagingPath(filepath.Dir(l.dest))
	if err != nil {
		return err
	}
	if err := linkToFolder(l.target, aside); err != nil {
		return err
	}
	if err := os.Remove(l.dest); err != nil {
		_ = os.Remove(aside)
		return err
	}
	if err := os.Rename(aside, l.dest); err != nil {
		_ = os.Remove(aside)
		return linkToFolder(l.target, l.dest)
	}
	return nil
}

// openFolders makes the links of this recovery anew that were created as
// links to a file, but lead to a folder that came back only after them. Call
// it when the junctions are in place too.
func (r *recoveryLinks) openFolders() {
	if r == nil {
		return
	}
	for i := range r.fileLinks {
		l := &r.fileLinks[i]
		if place, err := follow(l.dest, nil); err != nil {
			continue
		} else if info, err := statFn(place); err != nil || !info.IsDir() {
			continue
		}
		if err := l.remake(); err != nil {
			slog.Warn("bmr: a link to a folder could not be made anew", "link", l.dest, "error", err.Error())
		}
	}
	r.fileLinks = nil
}

// linkToFolder creates a symlink that leads to a folder. Windows has two
// kinds of links. os.Symlink takes the kind from the target, which can be
// missing: that makes a link to a file, which opens no folder later.
func linkToFolder(target, path string) error {
	if _, err := statFn(linkDestination(path, target)); err == nil {
		return symlinkFile(target, path)
	}
	return symlinkFolderFn(target, path)
}

// putLinkAt puts the recorded link that belongs at place there, if one does
// and is still missing: no folder may take its place. Its own turn comes
// later and finds it done.
func (r *recoveryLinks) putLinkAt(place string) error {
	if r.pending == nil {
		r.findPending()
	}
	l := r.pending[r.key(longNames(place))]
	if l == nil {
		return nil
	}
	info, err := os.Lstat(l.dest)
	stands := err == nil && l.stands(info)
	switch {
	case err == nil && !stands && l.junction != nil && r.carriers[r.key(l.dest)] == nil:
		return nil // The installer replaces nothing (securefs.InstallJunction).
	case !r.mayCarry(l):
		if err == nil && !isLink(l.dest, info) {
			return nil // It stands there instead of the link.
		}
		return errUsersLink
	case stands:
		return nil // Put there since.
	}
	if r.refused(l.dest) {
		return fmt.Errorf("the link at %s is refused", l.dest)
	}
	err = mkdirAllFn(filepath.Dir(place), 0o750)
	if err == nil {
		err = r.create(l)
	}
	if err != nil {
		if info, statErr := os.Lstat(place); statErr == nil && !isLink(place, info) {
			return nil // Something else stands there and stays.
		}
		return err
	}
	r.pending = nil // Other links can lie behind this one.
	return nil
}

// findPending lists the recorded links that are not in place yet, by the
// place where each really belongs. It also lists those this recovery put in
// place that are not the system's: they are still to be judged.
func (r *recoveryLinks) findPending() {
	r.pending = map[string]*recordedLink{}
	folders := map[string]string{}
	_ = r.each(func(l recordedLink) error {
		if l.mapped {
			return nil
		}
		if c := r.carriers[r.key(l.dest)]; c != nil && c.state == gaveWay {
			return nil
		} else if c == nil {
			if certain, possible, _ := r.found.Lookup(l.Group, l.Path); certain || possible {
				return nil // A file belongs there, or can.
			}
		}
		if info, err := os.Lstat(l.dest); err == nil && l.stands(info) && r.madeBy[r.key(l.dest)] == nil {
			return nil
		}
		parent := filepath.Dir(filepath.Clean(l.dest))
		folder, known := folders[parent]
		if !known {
			folder, _ = follow(parent, nil) // As far as it goes.
			folders[parent] = folder
		}
		r.pending[r.key(longNames(filepath.Join(folder, filepath.Base(l.dest))))] = &l
		return nil
	})
}

// maxLinkHops bounds a chain of links, as the system does.
const maxLinkHops = 40

var errLinkLoop = errors.New("the links lead in a circle")

// follow returns the place that path really names, also when it or folders on
// the way are missing. It goes name by name, so a mounted volume counts as a
// folder. at, if not nil, is called for every place on the way before it is
// looked at.
func follow(path string, at func(place string) error) (string, error) {
	separator := string(filepath.Separator)
	split := func(p string) (string, []string) {
		volume := filepath.VolumeName(p)
		return volume + separator, strings.Split(p[len(volume):], separator)
	}
	place, names := split(path)
	for hops := 0; len(names) > 0; {
		name := names[0]
		names = names[1:]
		switch name {
		case "", ".":
			continue
		case "..":
			place = filepath.Dir(place)
			continue
		}
		next := filepath.Join(place, name)
		if at != nil {
			if err := at(next); err != nil {
				return next, err
			}
		}
		info, err := os.Lstat(next)
		switch {
		case os.IsNotExist(err):
		case err != nil:
			return next, err
		case isLink(next, info):
			if hops++; hops > maxLinkHops {
				return next, errLinkLoop
			}
			target, err := os.Readlink(next)
			if err != nil {
				return next, err
			}
			target = withVolume(filepath.FromSlash(target), next)
			if filepath.IsAbs(target) {
				var more []string
				place, more = split(target)
				names = append(more, names...)
			} else {
				names = append(strings.Split(target, separator), names...)
			}
			continue
		case info.Mode().IsRegular() && len(names) > 0:
			return next, fmt.Errorf("%s is a file", next)
		}
		place = next
	}
	return place, nil
}

// isLink reports whether path is a symlink or junction. A volume mount
// point is neither: removing it would unmount the volume.
func isLink(path string, info os.FileInfo) bool {
	if info.Mode()&os.ModeSymlink != 0 {
		return true
	}
	if info.Mode()&os.ModeIrregular == 0 {
		return false
	}
	target, err := os.Readlink(path)
	return err == nil && !strings.Contains(strings.ToLower(target), "volume{")
}
