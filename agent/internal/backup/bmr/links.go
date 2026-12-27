package bmr

import (
	"fmt"
	"hash/maphash"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// recoveryLinks applies the rule of package linkcontent to a recovery: a
// link whose content is recovered too is left out, and the content stays.
//
// A recovery in place can do better for a link with content below it. The
// content came from the place the link leads to, and that place belongs to
// the same machine. So the link comes back first (carriers.go), and the
// content goes through it.
//
// A nil *recoveryLinks has no link to leave out.
type recoveryLinks struct {
	found *linkcontent.Links
	plan  *targetPathPlan
	fold  func(string) string
	// each visits every link of the recovery.
	each func(visit func(l recordedLink) error) error
	// carriers holds the links that carry the content below them.
	carriers map[string]*carrier
	// makers holds who made a link, by its key, if not the system. verdicts
	// tells whether a link to be created may carry content, followed whether
	// one that stands at a real place may (carrier_owner.go).
	makers             map[string][]maker
	verdicts, followed map[string]bool
	nested             int // calls of leadsHome within each other
	places             linkPlaces
	// seenParent is the folder look was asked for last, seenFolder where it
	// is, and barrier why nothing may be written there.
	seenParent, seenFolder, barrier string
	// usedParent is the folder that uses was last called for.
	usedParent string
	// linkToCome is set if look stopped at a link that is still to come, which
	// it does only for mustWait (mayWait, and seenWait for the last call).
	linkToCome, mayWait, seenWait bool
	// passed is the last recorded link that look went through, and onWay has
	// the places of all of them. carry holds those that something was restored
	// behind, and staysOutside the links left out for them (links_clash.go).
	passed       *recordedLink
	onWay        []string
	carry        map[string]struct{}
	staysOutside linkcontent.Examples
	// late holds the links that come last, by their key, and aside what
	// stood in their places (late_links.go).
	late  map[string]*lateLink
	aside []setAside
	// standing maps the destination of every link that gives way, or may, to
	// where the recorded link leads. Such a link can already be on the disk.
	standing map[string]string
	// leftOutFiles counts the symlink entries of manifest.Files left out:
	// the certain ones from the start, the others as they are decided.
	leftOutFiles int
	// linkNames holds the last name of every symlink, as anySpelling gives
	// it. kept maps the place of what this recovery restored under such a
	// name, as a hash to save memory, to its real path: the backup can hold
	// one place under two names, as a link and as content. shortNames is set
	// if a link has a name that can be short for any other one.
	linkNames  map[string]struct{}
	shortNames bool
	kept       map[uint64]string
	seed       maphash.Seed
	// lastParent is the folder realPath was asked for last, and where it is.
	lastParent, lastFolder string
	// forContent holds the links left out for what stood at their place, with
	// its kind. The rule learns of them for the notes only: the same link can
	// be recorded again.
	forContent []linkcontent.Entry
	// fileLinks holds the links this recovery put in place that open no
	// folder (Windows).
	fileLinks []recordedLink
	// createdFolders are the folders that links lead to and that were missing,
	// createdKeys their keys.
	createdFolders linkcontent.Examples
	createdKeys    map[string]struct{}
	// empty knows those that were empty (empty_folders.go), and files are the
	// entries of the snapshot.
	empty emptyFolders
	files []manifestFile
	// asked is the link LeftOut is asking about.
	asked struct {
		dest     string
		root     string // see ancestorRoot
		realDirs bool
		mapped   bool
	}
}

// recordedLink is a symlink or junction of the snapshot.
type recordedLink struct {
	linkcontent.Entry
	orig, dest, target string
	mapped             bool
	file               *manifestFile // of a symlink, nil for a junction
	// early is how often putLinkAt put it. Links can take each other's places
	// in turn without end, so from maxLinkHops on what stands there stays.
	early int
}

// recoveryNameFold is a var for tests.
var recoveryNameFold = linkcontent.HostNameFold()

// planLinks finds the links that give way to content, by where this recovery
// places each entry. It runs before the first write. Links it finds no
// longer count as planned links of plan: the content may go there.
func planLinks(manifest *snapshotManifest, plan *targetPathPlan, junctions *junctionPlan) (*recoveryLinks, error) {
	hasLinks := junctions != nil && len(junctions.actions) > 0
	for i := range manifest.Files {
		hasLinks = hasLinks || manifest.Files[i].Kind == "symlink"
	}
	if !hasLinks {
		return nil, nil
	}
	r := &recoveryLinks{plan: plan, files: manifest.Files, fold: recoveryNameFold, carry: map[string]struct{}{}, standing: map[string]string{}, carriers: map[string]*carrier{},
		linkNames: map[string]struct{}{}, kept: map[uint64]string{}, seed: maphash.MakeSeed()}
	r.each = func(visit func(recordedLink) error) error {
		for i := range manifest.Files {
			f := &manifest.Files[i]
			if f.Kind != "symlink" {
				continue
			}
			if e, rt, ok := r.place(*f); ok {
				if err := visit(recordedLink{Entry: e, orig: restoreSourcePath(*f), dest: rt.path, target: f.LinkTarget, mapped: rt.mapped, file: f}); err != nil {
					return err
				}
			}
		}
		if junctions == nil {
			return nil
		}
		for i := range junctions.actions {
			a := &junctions.actions[i]
			dest := a.base + a.relative
			if e, ok := placeEntry(a.display, dest, linkcontent.Link); ok {
				// A rewritten target means a mapping, like a mapped place.
				rt, err := plan.resolve(a.display)
				mapped := err != nil || rt.mapped || a.walkRelative != ""
				if err := visit(recordedLink{Entry: e, orig: a.display, dest: dest, target: a.target, mapped: mapped}); err != nil {
					return err
				}
			}
		}
		return nil
	}
	var err error
	r.found, err = linkcontent.Find(func(linksOnly bool, visit func(linkcontent.Entry) error) error {
		if !linksOnly {
			for _, f := range manifest.Files {
				if f.Kind == "symlink" {
					continue
				}
				if e, _, ok := r.place(f); ok {
					if err := visit(e); err != nil {
						return err
					}
				}
			}
		}
		return r.each(func(l recordedLink) error { return visit(l.Entry) })
	}, linkcontent.MapIndex{}, r.fold)
	if err != nil {
		return nil, err
	}
	r.found.Same = r.samePlace
	if err := r.each(func(l recordedLink) error {
		name := filepath.Base(l.dest)
		r.linkNames[anySpelling(name)] = struct{}{}
		r.shortNames = r.shortNames || canBeShort(name)
		certain, possible, err := r.found.Lookup(l.Group, l.Path)
		if err != nil || !certain && !possible {
			return err
		}
		r.standing[r.key(l.dest)] = linkDestination(l.dest, l.target)
		if plan != nil {
			delete(plan.linkDests, hostPathKey(l.dest, plan.m.hostSep))
		}
		spelling, onlyBelow, err := r.found.OnlyBelow(l.Group, l.Path)
		if err != nil {
			return err
		}
		if onlyBelow && !l.mapped {
			r.carriers[r.key(l.dest)] = &carrier{recordedLink: l, spelling: strings.TrimSuffix(filepath.Clean(l.dest), l.Path) + spelling}
		} else if certain && l.file != nil {
			r.leftOutFiles++
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return r, r.findMakers(manifest.Files)
}

// restored takes note of an entry that is in place now. A link can have stood
// there before, put by an earlier recovery that was stopped.
func (r *recoveryLinks) restored(f manifestFile, dest string) {
	if r == nil {
		return
	}
	r.carried(dest)
	if f.Kind == "symlink" {
		if !linkOpensFolder(dest) {
			r.fileLinks = append(r.fileLinks, recordedLink{dest: dest, target: f.LinkTarget})
		}
		r.linkPut(dest, false)
		return
	}
	name := filepath.Base(dest)
	if canBeShort(name) {
		name = filepath.Base(longNames(dest))
	}
	if _, ok := r.linkNames[anySpelling(name)]; !ok && !r.shortNames {
		return
	}
	place, ok := r.placeOf(dest)
	if !ok {
		return
	}
	if real := r.realPath(dest); real != dest {
		dest = real // A link on the way can still change.
	}
	r.kept[place] = dest
}

// restoredAt reports whether something this recovery restored, perhaps under
// another name, stands at dest.
func (r *recoveryLinks) restoredAt(dest string) (os.FileInfo, bool) {
	if len(r.kept) == 0 {
		return nil, false
	}
	a, err := os.Lstat(dest)
	if err != nil || a.Mode()&os.ModeSymlink != 0 {
		return nil, false
	}
	place, ok := r.placeOf(dest)
	if !ok {
		return nil, false
	}
	kept, ok := r.kept[place]
	if !ok {
		return nil, false
	}
	b, err := os.Lstat(kept) // Two places can share a hash.
	return a, err == nil && os.SameFile(a, b)
}

// realPath is dest without the links above it, as far as they go.
func (r *recoveryLinks) realPath(dest string) string {
	dest = filepath.Clean(dest)
	if parent := filepath.Dir(dest); parent != r.lastParent || r.lastFolder == "" {
		r.lastParent = parent
		r.lastFolder, _ = follow(parent, nil)
	}
	return filepath.Join(r.lastFolder, filepath.Base(dest))
}

// placeOf is a hash of what stands at dest, no link: the file itself, the
// folder that holds it, whatever path leads there, and its name in any
// spelling. The file alone is not enough, as hard links are other places. ok is
// false if nothing stands there.
func (r *recoveryLinks) placeOf(dest string) (place uint64, ok bool) {
	path := r.realPath(dest)
	folder, okFolder := identity(filepath.Dir(path))
	file, ok := identity(path)
	if !ok || !okFolder {
		return 0, false
	}
	name := filepath.Base(path)
	if canBeShort(name) {
		name = filepath.Base(longNames(path))
	}
	return maphash.Comparable(r.seed, struct {
		folder, file [2]uint64
		name         string
	}{folder, file, anySpelling(name)}), true
}

// anySpelling gives all names that some volume takes for one the same form:
// Windows and macOS each have their own rules for case, and macOS for
// composed letters. It gives it to other names too, so the file itself has the
// last word (os.SameFile).
func anySpelling(name string) string {
	ascii := true
	for i := range len(name) {
		ascii = ascii && name[i] < utf8.RuneSelf
	}
	if ascii {
		return strings.ToLower(name)
	}
	return strings.Map(func(c rune) rune {
		if unicode.In(c, unicode.M, unicode.Cf) {
			return -1
		}
		return unicode.ToLower(unicode.ToUpper(c))
	}, cases.Fold().String(norm.NFKD.String(name)))
}

// canBeShort reports whether name can be a short name (`PROGRA~1`), which
// Windows gives to a file in addition to its own.
func canBeShort(name string) bool {
	base, _, _ := strings.Cut(name, ".")
	_, number, found := strings.Cut(base, "~")
	return found && len(base) <= 8 && number != "" && strings.Trim(number, "0123456789") == ""
}

// keepsContent reports whether the link f gives way to what this recovery
// restored at its place under another name.
func (r *recoveryLinks) keepsContent(f manifestFile) bool {
	e, rt, ok := r.place(f)
	if !ok {
		return false
	}
	info, restored := r.restoredAt(rt.path)
	if !restored {
		return false
	}
	kind := linkcontent.File
	if info.IsDir() {
		kind = linkcontent.Folder
	}
	e.Kind = kind
	r.forContent = append(r.forContent, e)
	return true
}

// samePlace is linkcontent.Links.Same for the link r.asked describes. It is
// asked after every file and folder.
func (r *recoveryLinks) samePlace(_, link, content string, folder bool) bool {
	content = strings.TrimSuffix(r.asked.dest, link) + content
	if r.asked.mapped {
		// Below another link the entry itself is refused, with the reason.
		if ensureNoLinkAncestor(r.asked.root, content, r.asked.realDirs) != nil {
			return false
		}
		if folder {
			// It can still be missing: its content failed, or is a junction,
			// which comes later. An error shows below.
			_ = os.MkdirAll(content, 0o750)
		}
	}
	a, err := os.Lstat(content)
	if err != nil {
		return false
	}
	b, err := os.Lstat(r.asked.dest)
	return err == nil && os.SameFile(a, b)
}

func (r *recoveryLinks) place(f manifestFile) (linkcontent.Entry, restoreTarget, bool) {
	orig := restoreSourcePath(f)
	rt, err := r.plan.resolve(orig)
	if err != nil {
		return linkcontent.Entry{}, restoreTarget{}, false
	}
	kind := linkcontent.File
	switch f.Kind {
	case "symlink":
		kind = linkcontent.Link
	case "dir":
		kind = linkcontent.Folder
	}
	e, ok := placeEntry(orig, rt.path, kind)
	return e, rt, ok
}

// placeEntry describes an entry recorded at orig and recovered to dest. The
// group is what remains of the two paths without their common end: an entry
// and the content below it share it when both follow one mapping, and only
// then does the content below the recorded link land below its destination.
func placeEntry(orig, dest string, kind linkcontent.Kind) (linkcontent.Entry, bool) {
	from, okFrom := parseMatchPath(orig)
	to, okTo := parseMatchPath(dest)
	if !okFrom || !okTo || len(to.comps) == 0 {
		return linkcontent.Entry{}, false
	}
	i, j := len(from.comps), len(to.comps)
	same := func(a, b string) bool {
		return a == b || from.style == windowsPathStyle && strings.EqualFold(a, b)
	}
	for i > 0 && j > 0 && same(from.comps[i-1], to.comps[j-1]) {
		i, j = i-1, j-1
	}
	return linkcontent.Entry{
		Group: from.key(i) + "\x00" + to.key(j),
		Path:  strings.Join(to.comps, string(filepath.Separator)),
		Kind:  kind,
	}, true
}

// key is the comparison form of a destination.
func (r *recoveryLinks) key(path string) string { return placeKey(path, r.fold) }

func placeKey(path string, fold func(string) string) string {
	if mp, ok := parseMatchPath(path); ok && mp.style == windowsPathStyle {
		return mp.key(len(mp.comps)) // `\\?\C:\x` is `C:\x`
	}
	path = filepath.Clean(path)
	if fold != nil {
		path = fold(path)
	}
	return path
}

// The index is in memory, so lookup and leftOut cannot fail.
func (r *recoveryLinks) lookup(f manifestFile) (certain, possible bool) {
	e, _, ok := r.place(f)
	if !ok {
		return false, false
	}
	certain, possible, _ = r.found.Lookup(e.Group, e.Path)
	return certain, possible
}

func (r *recoveryLinks) leftOut(f manifestFile) bool {
	e, rt, ok := r.place(f)
	return ok && r.gone(e, rt.path, restoreSourcePath(f))
}

// keepsJunction reports whether the junction a stood in its place or was put
// there with its content.
func (r *recoveryLinks) keepsJunction(a junctionAction) bool {
	if r == nil {
		return false
	}
	c := r.carriers[r.key(a.base+a.relative)]
	if c == nil || c.state != carries {
		return false
	}
	info, err := os.Lstat(c.dest)
	return err == nil && c.stands(info)
}

// leftOutJunction reports whether the junction a gives way to content.
func (r *recoveryLinks) leftOutJunction(a junctionAction) bool {
	if r == nil {
		return false
	}
	dest := a.base + a.relative
	if c := r.carriers[r.key(dest)]; c != nil {
		return c.state == gaveWay
	}
	e, ok := placeEntry(a.display, dest, linkcontent.Link)
	return ok && r.gone(e, dest, a.display)
}

func (r *recoveryLinks) gone(e linkcontent.Entry, dest, orig string) bool {
	r.asked.dest, r.asked.mapped = filepath.Clean(dest), false
	if rt, err := r.plan.resolve(orig); err == nil && rt.mapped {
		r.asked.mapped = true
		r.asked.root, r.asked.realDirs = ancestorRoot(rt, orig)
	}
	left, _ := r.found.LeftOut(e.Group, e.Path)
	return left
}

// expected is how many of n manifest entries this recovery restores.
func (r *recoveryLinks) expected(n int) int {
	if r == nil {
		return n
	}
	return n - r.leftOutFiles
}

// notes describes the links left out. Call it when the recovery is over.
func (r *recoveryLinks) notes() []string {
	if r == nil {
		return nil
	}
	// The index is in memory: no error.
	for _, e := range r.forContent {
		_ = r.found.GiveWay(e.Group, e.Path, e.Kind)
	}
	notes, _ := r.found.Notes(func(visit func(linkcontent.Noted) error) error {
		return r.each(func(l recordedLink) error {
			if c := r.carriers[r.key(l.dest)]; c != nil && c.state != gaveWay {
				return nil
			}
			return visit(linkcontent.Noted{Group: l.Group, Path: l.Path, Display: l.orig, Target: l.target, Now: func() linkcontent.Place {
				info, err := os.Lstat(l.dest)
				switch {
				case err != nil:
					return linkcontent.Other
				case info.IsDir():
					return linkcontent.PlainFolder
				case info.Mode().IsRegular():
					return linkcontent.PlainFile
				}
				return linkcontent.Other
			}})
		})
	})
	if r.staysOutside.Count > 0 {
		notes = append(notes, fmt.Sprintf("%d link(s) not recreated: the backup records another link at the same place, and files of this recovery lie behind that one: %s", r.staysOutside.Count, r.staysOutside))
	}
	wereEmpty := r.foldersBehindLinks()
	if r.createdFolders.Count > 0 {
		notes = append(notes, fmt.Sprintf("%d folder(s) that links lead to did not exist and were created: %s. If a volume belongs there, mount it and run the recovery again", r.createdFolders.Count, r.createdFolders))
	}
	if wereEmpty.Count > 0 {
		notes = append(notes, fmt.Sprintf("%d folder(s) that links lead to were empty, and the content behind the links went into them: %s. If a volume belongs there, it was not mounted: empty the folder, mount the volume and run the recovery again", wereEmpty.Count, wereEmpty))
	}
	return notes
}

// wrongLink returns a link that already stands on the disk where this
// recovery puts content instead, at or above target, and that would carry
// the write to another place. In place, a link to the folder the backup
// recorded is fine. A mapped destination has no link of its own.
func (r *recoveryLinks) wrongLink(target, kind string, mapped bool) (string, bool) {
	if r == nil || len(r.standing) == 0 {
		return "", false
	}
	cur := filepath.Clean(target)
	if kind != "dir" {
		// A file or link replaces a link at its own path by name.
		cur = filepath.Dir(cur)
	}
	for ; cur != filepath.Dir(cur); cur = filepath.Dir(cur) {
		recorded, ok := r.standing[r.key(cur)]
		if !ok {
			continue
		}
		info, err := os.Lstat(cur)
		if err != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 {
			continue
		}
		leads, err := os.Readlink(cur)
		if mapped || err != nil || !sameHostPath(linkDestination(cur, leads), recorded) && !sameFolder(linkDestination(cur, leads), recorded) {
			return cur, true
		}
	}
	return "", false
}

// replacesLink reports whether a symlink stands at target that no note
// mentions: the recovered file replaces it.
func (r *recoveryLinks) replacesLink(target string) bool {
	if r != nil {
		if _, noted := r.standing[r.key(target)]; noted {
			return false
		}
	}
	info, err := os.Lstat(target)
	return err == nil && info.Mode()&os.ModeSymlink != 0
}

// makeRoom removes an empty folder at the path of a recorded link, where
// the file from the backup belongs. Recreating the link removes it as well.
func (r *recoveryLinks) makeRoom(target string, mapped bool) {
	if r == nil || mapped {
		return
	}
	if _, ok := r.standing[r.key(target)]; !ok {
		return
	}
	if info, err := os.Lstat(target); err == nil && info.IsDir() {
		_ = os.Remove(target) // A folder with content stays, and refuses the file.
	}
}

// checkAncestors refuses a mapped destination below a link.
func checkAncestors(dest restoreTarget, orig string) error {
	root, realDirs := ancestorRoot(dest, orig)
	return ensureNoLinkAncestor(root, dest.path, realDirs)
}

// ancestorRoot is where the walk of checkAncestors starts: the root the
// mapping gives, whose own links are the operator's. Below a folder
// mapping's target every existing component must be a real directory
// (realDirs), the same rule as for the target itself, so a Windows junction
// is refused there too.
func ancestorRoot(dest restoreTarget, orig string) (root string, realDirs bool) {
	if dest.folderRoot != "" {
		return dest.folderRoot, true
	}
	return symlinkAncestorBase(orig, dest.path), false
}

// linkDestination is where a link at path with the given target leads.
func linkDestination(path, target string) string {
	target = withVolume(target, path)
	if filepath.IsAbs(target) {
		return filepath.Clean(target)
	}
	return filepath.Join(filepath.Dir(path), target)
}

// withVolume completes the target of a link at path: on Windows `\Data` leads
// to the root of the drive of the link.
func withVolume(target, path string) string {
	if target != "" && os.IsPathSeparator(target[0]) && filepath.VolumeName(target) == "" {
		return filepath.VolumeName(path) + target
	}
	return target
}

func sameHostPath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// sameFolder reports whether two paths lead to one folder, for example
// because they differ only by case.
func sameFolder(a, b string) bool {
	x, err := statFn(a)
	if err != nil {
		return false
	}
	y, err := statFn(b)
	return err == nil && x.IsDir() && os.SameFile(x, y)
}
