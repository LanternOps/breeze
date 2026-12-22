package bmr

import (
	"fmt"
	"iter"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// recoveryLinks applies the rule of package linkcontent to a recovery: a
// link whose content is recovered too is left out, and the content stays. A
// nil *recoveryLinks has no link to leave out.
type recoveryLinks struct {
	found *linkcontent.Links
	plan  *targetPathPlan
	fold  func(string) string
	// standing maps the destination of every link that gives way, or may, to
	// where the recorded link leads. Such a link can already be on the disk.
	standing map[string]string
	// leftOutFiles counts the symlink entries of manifest.Files left out:
	// the certain ones from the start, the others as they are decided.
	leftOutFiles int
	// linkDest is the destination LeftOut is asking about. linkReachable is
	// false when a link above it would carry a mapped entry elsewhere.
	linkDest      string
	linkReachable bool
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
	r := &recoveryLinks{plan: plan, fold: recoveryNameFold, standing: map[string]string{}}
	// links visits every link with its destination and recorded target.
	links := func(visit func(e linkcontent.Entry, dest, target string) error) error {
		for _, f := range manifest.Files {
			if f.Kind != "symlink" {
				continue
			}
			if e, dest, ok := r.place(f); ok {
				if err := visit(e, dest, f.LinkTarget); err != nil {
					return err
				}
			}
		}
		if junctions == nil {
			return nil
		}
		for _, a := range junctions.actions {
			if e, ok := placeEntry(a.display, a.base+a.relative, linkcontent.Link); ok {
				if err := visit(e, a.base+a.relative, a.target); err != nil {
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
		return links(func(e linkcontent.Entry, _, _ string) error { return visit(e) })
	}, linkcontent.MapIndex{}, r.fold)
	if err != nil {
		return nil, err
	}
	r.found.Same = func(_, link, content string, below bool) bool {
		if !r.linkReachable {
			return false // The entry itself is refused, with the reason.
		}
		// Asked after every file and folder. A folder can still be missing:
		// its content failed, or is a junction, which comes later.
		content = strings.TrimSuffix(r.linkDest, link) + content
		if _, wrong := r.wrongLink(content, "dir", true); below && !wrong {
			// An error shows below: the folder is then not there to compare.
			_ = os.MkdirAll(content, 0o750)
		}
		a, err := os.Lstat(content)
		if err != nil {
			return false
		}
		b, err := os.Lstat(r.linkDest)
		return err == nil && os.SameFile(a, b)
	}
	for _, f := range manifest.Files {
		if f.Kind == "symlink" {
			if certain, _ := r.lookup(f); certain {
				r.leftOutFiles++
			}
		}
	}
	return r, links(func(e linkcontent.Entry, dest, target string) error {
		certain, possible, err := r.found.Lookup(e.Group, e.Path)
		if err != nil || !certain && !possible {
			return err
		}
		r.standing[r.key(dest)] = linkDestination(dest, target)
		if plan != nil {
			delete(plan.linkDests, hostPathKey(dest, plan.m.hostSep))
		}
		return nil
	})
}

func (r *recoveryLinks) place(f manifestFile) (linkcontent.Entry, string, bool) {
	orig := restoreSourcePath(f)
	dest, err := r.plan.resolve(orig)
	if err != nil {
		return linkcontent.Entry{}, "", false
	}
	kind := linkcontent.File
	switch f.Kind {
	case "symlink":
		kind = linkcontent.Link
	case "dir":
		kind = linkcontent.Folder
	}
	e, ok := placeEntry(orig, dest.path, kind)
	return e, dest.path, ok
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

func (r *recoveryLinks) key(path string) string {
	path = filepath.Clean(path)
	if r.fold != nil {
		path = r.fold(path)
	}
	return path
}

// entries yields the files to recover, without the links left out. A link
// that only the target volume can decide about comes last, when its content
// is in place.
func (r *recoveryLinks) entries(files []manifestFile) iter.Seq[manifestFile] {
	return func(yield func(manifestFile) bool) {
		var undecided []manifestFile
		for _, f := range files {
			if r != nil && f.Kind == "symlink" {
				certain, possible := r.lookup(f)
				if possible {
					undecided = append(undecided, f)
					continue
				}
				if certain && r.leftOut(f) {
					continue
				}
			}
			if !yield(f) {
				return
			}
		}
		for _, f := range undecided {
			if r.leftOut(f) {
				r.leftOutFiles++
				continue
			}
			if !yield(f) {
				return
			}
		}
	}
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
	e, dest, ok := r.place(f)
	return ok && r.gone(e, dest, restoreSourcePath(f))
}

func (r *recoveryLinks) leftOutJunction(a junctionAction) bool {
	if r == nil {
		return false
	}
	e, ok := placeEntry(a.display, a.base+a.relative, linkcontent.Link)
	return ok && r.gone(e, a.base+a.relative, a.display)
}

func (r *recoveryLinks) gone(e linkcontent.Entry, dest, orig string) bool {
	r.linkDest, r.linkReachable = filepath.Clean(dest), true
	if rt, err := r.plan.resolve(orig); err == nil && rt.mapped {
		r.linkReachable = checkAncestors(rt, orig) == nil
	}
	left, _ := r.found.LeftOut(e.Group, e.Path, orig)
	return left
}

// expected is how many of n manifest entries this recovery restores.
func (r *recoveryLinks) expected(n int) int {
	if r == nil {
		return n
	}
	return n - r.leftOutFiles
}

func (r *recoveryLinks) notes() []string {
	if r == nil {
		return nil
	}
	return r.found.Notes()
}

// wrongLink returns a link that already stands on the disk where this
// recovery puts content instead, at or above target, and that would carry
// the write to another place. In place, the link the backup recorded is
// fine: it leads to where the content came from (`/lib` on a reinstalled
// system). A mapped destination has no link of its own.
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
		if mapped || err != nil || !sameHostPath(linkDestination(cur, leads), recorded) {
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

// checkAncestors refuses a mapped destination below a link. The walk starts
// at the root the mapping gives, whose own links are the operator's.
func checkAncestors(dest restoreTarget, orig string) error {
	base := symlinkAncestorBase(orig, dest.path)
	if dest.folderRoot != "" {
		base = dest.folderRoot
	}
	// Below a folder mapping's target every existing component must be a
	// real directory, the same rule as for the target itself (so a Windows
	// junction is refused there too).
	return ensureNoLinkAncestor(base, dest.path, dest.folderRoot != "")
}

// linkDestination is where a link at path with the given target leads.
func linkDestination(path, target string) string {
	if filepath.IsAbs(target) {
		return filepath.Clean(target)
	}
	return filepath.Join(filepath.Dir(path), target)
}

func sameHostPath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// downloadReplacingLink downloads an object to targetPath. A symlink there
// is replaced by name, never written through, and is put back when the
// download fails.
func downloadReplacingLink(provider providers.BackupProvider, backupPath, targetPath string) error {
	info, err := os.Lstat(targetPath)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		return provider.Download(backupPath, targetPath)
	}
	aside, err := integrity.StagingPath(filepath.Dir(targetPath))
	if err != nil {
		return err
	}
	if err := os.Rename(targetPath, aside); err != nil {
		return fmt.Errorf("replace the link at the destination: %w", err)
	}
	if err := provider.Download(backupPath, targetPath); err != nil {
		_ = os.Remove(targetPath) // A partial file. The rename reports what matters.
		if back := os.Rename(aside, targetPath); back != nil {
			return fmt.Errorf("%w (the link that was there could not be put back: %v)", err, back)
		}
		return err
	}
	if err := os.Remove(aside); err != nil {
		slog.Warn("bmr: could not remove a replaced link", "path", aside, "error", err.Error())
	}
	return nil
}
