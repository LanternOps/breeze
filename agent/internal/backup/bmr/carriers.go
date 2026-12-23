package bmr

import (
	"errors"
	"iter"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

// carrier is a link that a recovery in place restores before the content
// below its path, which then goes through it to where it came from.
//
// The entries are taken in layers: first those below no carrier, then the
// links that belong to them, then the content below one carrier, and so on.
// Neither the order of the entries in the snapshot nor what stood on the
// machine changes the result.
type carrier struct {
	recordedLink
	// spelling is the path of the link as the content below it spells it.
	spelling string
	state    carrierState
}

type carrierState byte

const (
	notReached carrierState = iota
	carries                 // the link stands and leads to a folder
	gaveWay                 // the content goes into an ordinary folder
)

// entries yields the files to recover, without the links left out. A link
// that only the target volume can decide about comes last, when its content
// is in place.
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
		var undecided []int
		offer := func(i int) bool {
			f := files[i]
			if f.Kind == "symlink" {
				certain, possible := r.lookup(f)
				if possible {
					undecided = append(undecided, i)
					return true
				}
				if certain && r.leftOut(f) {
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
		for i, f := range files {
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
				if layer < len(links) {
					for _, i := range links[layer] {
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
		for _, i := range undecided {
			if r.leftOut(files[i]) {
				r.leftOutFiles++
				continue
			}
			if !yield(files[i]) {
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
	var standing []*carrier
	for _, c := range r.carriers {
		switch n := r.depth(c.dest); {
		case n > layer:
			last = false
		case n < layer:
		case c.create() != nil:
			r.giveWay(c)
		case !c.meetsContent():
			c.state = carries // Another name on this volume.
		default:
			standing = append(standing, c)
		}
	}
	// One link can lead through another, which must reach its folder first.
	for progress := true; progress; {
		progress = false
		standing = slices.DeleteFunc(standing, func(c *carrier) bool {
			if !c.leadsToFolder() {
				return false
			}
			c.state, progress = carries, true
			return true
		})
	}
	for _, c := range standing {
		r.giveWay(c)
	}
	return last
}

// create puts the link at its path: over another link, a file or an empty
// folder, never over a folder with content.
func (c *carrier) create() error {
	if info, err := os.Lstat(c.dest); err == nil && info.Mode()&os.ModeIrregular != 0 && !isLink(c.dest, info) {
		return errors.New("a volume or another special folder stands there")
	}
	if c.junction == nil {
		return restoreContentlessEntry(c.dest, *c.file)
	}
	if info, err := os.Lstat(c.dest); err == nil && !c.stands(info) && (info.IsDir() || isLink(c.dest, info)) {
		if err := os.Remove(c.dest); err != nil {
			return err
		}
	}
	a := c.junction
	_, err := installJunctionFn(a.base, a.relative, a.target, a.winAttrs)
	return err
}

// stands reports whether the recorded junction is already there.
func (c *carrier) stands(info os.FileInfo) bool {
	leads, err := os.Readlink(c.dest)
	return err == nil && isLink(c.dest, info) && sameHostPath(linkDestination(c.dest, leads), linkDestination(c.dest, c.target))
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
	_ = r.found.GiveWay(c.Group, c.Path) // The index is in memory: no error.
	if info, err := os.Lstat(c.dest); err == nil && isLink(c.dest, info) {
		// If it cannot be removed, the content is refused or fails there.
		_ = os.Remove(c.dest)
	}
}

// maxLinkHops bounds a chain of links, as the system does.
const maxLinkHops = 40

// leadsToFolder reports whether the link leads to a folder, and creates the
// folder if only that is missing.
func (c *carrier) leadsToFolder() bool {
	path := c.dest
	for range maxLinkHops {
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			if os.MkdirAll(path, 0o750) != nil {
				return false
			}
			break
		}
		if err != nil {
			return false
		}
		if !isLink(path, info) {
			break
		}
		target, err := os.Readlink(path)
		if err != nil {
			return false
		}
		if !filepath.IsAbs(target) {
			// Relative to the real folder of the link, not to its name.
			dir, err := filepath.EvalSymlinks(filepath.Dir(path))
			if err != nil {
				return false
			}
			target = filepath.Join(dir, target)
		}
		path = target
	}
	if runtime.GOOS == "windows" && c.junction == nil {
		// Windows fixes at its creation whether a link leads to a folder.
		if os.Remove(c.dest) != nil || c.create() != nil {
			return false
		}
	}
	info, err := os.Stat(c.dest)
	return err == nil && info.IsDir()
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
