package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// A fresh helper can infer the kind, but not the volume, from the base.
func (r *streamRun) reconcileRoots(ctx context.Context, paths []string) (map[int]seedinventory.RootIdentity, error) {
	if r.seed.crashes == nil {
		return nil, nil
	}
	stat := r.mountStat
	if stat == nil {
		stat = literalpath.Lstat
	}
	unknown := false
	if r.seed.state != nil {
		var err error
		if unknown, err = stateFileExists(r.seed.state, volumesUnknownFile); err != nil {
			return nil, err
		}
	}
	checks, err := map[int]seedinventory.RootIdentity(nil), error(seedinventory.ErrTorn)
	if !unknown {
		checks, err = seedinventory.RootIdentities(ctx, r.seed.crashes.dir, paths, stat, func(path string, cause error) error {
			live := livePathForVSS(path, r.shadows)
			r.recordScan(fmt.Errorf("unverified seed mount %s: %w", live, cause))
			return r.seed.volumeGap(live)
		})
	}
	if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
		return nil, errBackupStopped
	}
	if errors.Is(err, seedinventory.ErrTorn) {
		// Nothing tells whether a volume is missing now. Keep the old copy of
		// everything that the walk does not find. The damaged list stays, so
		// that the next slice of this series does the same.
		file := filepath.Join(r.seed.crashes.dir.Name(), "directories")
		if unknown {
			file = filepath.Join(r.seed.state.Name(), volumesUnknownFile)
		}
		log.Warn("the volumes of the earlier parts are not known, keeping what this part does not find", "path", file)
		checks, err = map[int]seedinventory.RootIdentity{}, nil
		r.seed.reconcile.volumesUnknown, r.seed.reconcile.otherVolume = true, nil
		for _, path := range paths {
			// What the walk finds is current, so this is no gap of a changed volume.
			err = errors.Join(err, r.seed.unknownPath(livePathForVSS(cleanBackupRoot(path), r.shadows)))
		}
	}
	if err != nil || len(checks) == len(paths) || r.base == nil {
		return checks, err
	}
	infer := func(i int, file bool) {
		if _, ok := checks[i]; !ok {
			checks[i] = seedinventory.RootIdentity{File: file}
		}
	}
	err = r.visitBaseRoots(ctx, func(i int, rel string, f SnapshotFile) error {
		infer(i, rel == "." && f.Kind != KindDir)
		return nil
	})
	for _, j := range r.base.metadata.Junctions {
		err = errors.Join(err, r.visitRoots(r.base.names.liveKey(junctionKey(j)), func(i int, rel string) error {
			infer(i, rel == ".")
			return nil
		}))
	}
	return checks, err
}

// Visit every base ordinal, including duplicates and tainted entries, for
// every selected folder that contains it. SeedRoot names only the folder that
// uploaded it, and a part can end before an overlapping folder does the same.
// This extra pass is only needed for empty roots or missing local inventory.
func (r *streamRun) visitBaseRoots(ctx context.Context, visit func(int, string, SnapshotFile) error) error {
	return r.base.entries.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		f, _, err := decodeCheckpoint(row, r.base.names.entryKey)
		if err != nil {
			return err
		}
		return r.visitRoots(r.base.names.entryKey(f), func(i int, rel string) error { return visit(i, rel, f) })
	})
}

func (r *streamRun) visitRoots(key string, visit func(int, string) error) error {
	for i, root := range r.seed.roots {
		rel, err := r.base.names.relative(root, key)
		if err == nil && seedinventory.LocalPath(rel) {
			if err := visit(i, rel); err != nil {
				return err
			}
		}
	}
	return nil
}

// replacedRoots are the selected folders with a file or link in their place,
// or in the place of a folder above them.
type replacedRoots struct {
	leaves []string     // what replaced a folder whose content is kept
	kept   map[int]bool // selected folders whose content is kept
	gone   map[int]bool // missing selected items with nothing to protect against the leaf
}

// A selected folder can be a volume that is not mounted, with a file or link
// at its mount point. Find those whose content the previous part still
// holds, before the walk: another selected folder can hold the replacement
// too. Such a leaf cannot be restored beside the content, so it stays out of
// every folder. Without content there is nothing to protect.
func (r *streamRun) findReplacedRoots(ctx context.Context, paths []string, checks map[int]seedinventory.RootIdentity) (replacedRoots, error) {
	found := replacedRoots{kept: map[int]bool{}, gone: map[int]bool{}}
	leaves, files := map[int]string{}, map[int]string{}
	for i, prior := range checks {
		root := cleanBackupRoot(paths[i])
		switch leaf := leafAbove(root); {
		case leaf == "" || prior.File && leaf == root:
		case prior.File:
			files[i] = leaf
		default:
			leaves[i] = leaf
		}
	}
	names := r.seed.names
	folders := map[int]bool{} // selected folders that held folders, at least
	inside := func(key, label string, held map[int]bool) {
		if r.seed.excluded(key, label) {
			return
		}
		for i := range leaves {
			if rel, err := names.relative(r.seed.roots[i], key); err == nil && rel != "." && seedinventory.LocalPath(rel) {
				held[i] = true
			}
		}
	}
	if r.base != nil && len(leaves) > 0 {
		for _, j := range r.base.metadata.Junctions {
			inside(names.liveKey(junctionKey(j)), "", found.kept)
		}
		if err := r.base.entries.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, _, err := decodeCheckpoint(row, r.base.names.entryKey)
			if err == nil && f.Kind == KindDir {
				inside(string(walkKey(row)), f.SeedRoot, folders)
			} else if err == nil {
				inside(string(walkKey(row)), f.SeedRoot, found.kept)
			}
			return err
		}); err != nil {
			return found, err
		}
	}
	for i := range found.kept {
		found.leaves = append(found.leaves, leaves[i])
	}
	for i := range folders {
		// Folders alone are no content, as in matchProtected. They only stay if
		// no file would come in their place.
		if leaf := leaves[i]; !found.kept[i] && (found.leaf(leaf) || !r.takes(leaf, paths)) {
			found.kept[i] = true
			found.leaves = append(found.leaves, leaf)
		}
	}
	for i, leaf := range leaves {
		switch {
		case found.kept[i]:
		case leaf == cleanBackupRoot(paths[i]):
			checks[i] = seedinventory.RootIdentity{File: true}
		default:
			found.gone[i] = true
		}
	}
	for i, leaf := range files {
		// A leaf that is left out for a folder, or that cannot be read, does not
		// stand against the old copy.
		found.gone[i] = !found.leaf(leaf) && r.takes(leaf, paths)
	}
	return found, nil
}

// takes reports whether the regular file at path can get into the backup.
func (r *streamRun) takes(path string, paths []string) bool {
	info, err := literalpath.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !r.walks(path, paths) {
		return false
	}
	// Never open what the walk would not read, such as a cloud file.
	if _, skip := skipBackupDataFile(path, info); skip {
		return false
	}
	f, err := literalpath.Open(path)
	return err == nil && f.Close() == nil
}

// walks reports whether the walk of any selected folder takes the file at
// path. The walk does not follow links, not even a selected one.
func (r *streamRun) walks(path string, paths []string) bool {
	return slices.ContainsFunc(paths, func(root string) bool {
		root = cleanBackupRoot(root)
		rel, err := filepath.Rel(root, path)
		if err != nil || !seedinventory.LocalPath(rel) {
			return false
		}
		if rel == "." {
			return !r.seed.exclude.matches(filepath.Base(path))
		}
		for ; rel != "."; rel = filepath.Dir(rel) {
			if r.seed.exclude.matches(filepath.ToSlash(rel)) {
				return false
			}
			info, err := literalpath.Lstat(cleanBackupRoot(filepath.Join(root, filepath.Dir(rel))))
			if err != nil || !info.IsDir() {
				return false
			}
		}
		return true
	})
}

// leafAbove returns the file or link at path. If there is nothing, it returns
// the file in place of a folder above it. A link there can lead to a volume
// that is not available, and ordinary backups hold it beside the content.
func leafAbove(path string) string {
	if info, err := literalpath.Lstat(path); err == nil {
		if info.IsDir() {
			return ""
		}
		return path
	}
	for parent := filepath.Dir(path); parent != path; path, parent = parent, filepath.Dir(parent) {
		if info, err := literalpath.Lstat(parent); err == nil {
			if info.Mode().IsRegular() {
				return parent
			}
			return ""
		}
	}
	return ""
}

// The walk names a file as on disk, which can differ from a selection in case.
func (r replacedRoots) leaf(path string) bool {
	return slices.ContainsFunc(r.leaves, func(leaf string) bool {
		if path == leaf || !strings.EqualFold(path, leaf) {
			return path == leaf
		}
		one, err := literalpath.Lstat(path)
		if err != nil {
			return false
		}
		two, err := literalpath.Lstat(leaf)
		return err == nil && os.SameFile(one, two)
	})
}

func (r *streamRun) keepReplacedRoot(i int) error {
	root := cleanBackupRoot(r.seed.roots[i])
	r.seed.reconcile.replacedRoots.add(root)
	r.recordScan(errors.New(replacedRootWarning(root)))
	return r.seed.unknownPath(root)
}

func replacedRootWarning(root string) string {
	return fmt.Sprintf("The selected folder %s is no longer a folder. Breeze kept its files from the previous backup and did not back up what replaced it. Check that the folder is available before the next backup.", root)
}

// namedSample bounds what a result names, not what it counts.
type namedSample struct {
	names []string
	count int
}

func (s *namedSample) add(name string) {
	s.count++
	if len(s.names) < 3 {
		s.names = append(s.names, name)
	}
}

func (s namedSample) more() int { return s.count - len(s.names) }

func bothKindsWarning(name string) string {
	return fmt.Sprintf("%s was backed up both as a file or link and as a folder. Breeze could not check which one is current and kept both. A restore cannot return both at once. To restore the folder, select the items inside it. Check that the folder around it is available before the next backup.", name)
}

const volumesUnknownWarning = "Breeze could not check whether a volume in the selected folders was missing. Breeze kept the earlier versions of all files that it did not find. This can include deleted files. Check that all volumes are available before the next backup."

const keptSpellingWarning = "Breeze could not check whether a selected folder is the same folder as in the last complete backup. Breeze kept the earlier versions of files that it did not find. Check that the selected folders are available before the next backup."

// The previous content that a closing backup kept without seeing it in the
// source. A few examples each are enough, whatever the share of other files.
func (r *seedReconcile) keptWarnings() []string {
	var kept []string
	if r.emptyRoot != "" {
		kept = append(kept, emptyRootWarning(r.emptyRoot))
	}
	for _, root := range r.replacedRoots.names {
		kept = append(kept, replacedRootWarning(root))
	}
	if n := r.replacedRoots.more(); n > 0 {
		kept = append(kept, fmt.Sprintf("Breeze also kept the files of %d more selected folder(s) that are no longer folders.", n))
	}
	for _, name := range r.both.names {
		kept = append(kept, bothKindsWarning(name))
	}
	if n := r.both.more(); n > 0 {
		kept = append(kept, fmt.Sprintf("The same applies to %d more name(s).", n))
	}
	if r.volumesUnknown {
		kept = append(kept, volumesUnknownWarning)
	}
	if len(r.keptSpellings) > 0 {
		kept = append(kept, keptSpellingWarning)
	}
	return kept
}

func emptyRootWarning(root string) string {
	return fmt.Sprintf("The selected folder %s was empty. Breeze kept its files from the previous backup. Check that the folder is available before the next backup.", root)
}

// Retain the gap for a possible checkpoint. A successful empty listing
// carries no warning on an ordinary incremental, including a fitting trial.
// An empty selection can be an unmounted share. Ignore intentional
// exclusions and report at most one failed listing per configured root.
func (r *streamRun) checkEmptyRoots(ctx context.Context, empty map[int]bool) error {
	return r.visitBaseRoots(ctx, func(i int, rel string, f SnapshotFile) error {
		// A selected file replaced by a directory was never a populated
		// volume, and an empty folder can be an entry of another selected
		// folder. Only an old child makes an empty listing ambiguous.
		if rel == "." {
			return nil
		}
		alreadyReported, candidate := empty[i]
		label := f.SeedRoot
		if label != "" {
			label = fmt.Sprintf("path_%d", i) // the exclusions of this folder count
		}
		if !candidate || r.seed.excluded(r.base.names.entryKey(f), label) {
			return nil
		}
		delete(empty, i)
		root := cleanBackupRoot(r.seed.roots[i])
		if !r.seed.autoSlice() {
			if r.autoSliceEnabled() {
				// Keep one example for a lost result, independent of the
				// proportion of other files backed up successfully.
				if r.seed.reconcile.emptyRoot == "" {
					r.seed.reconcile.emptyRoot = root
				}
				if alreadyReported {
					return nil
				}
				r.recordScan(errors.New(emptyRootWarning(root)))
			} else {
				r.recordScan(fmt.Errorf("empty listing for previously populated backup root %s", root))
			}
		}
		return r.seed.unknownPath(root)
	})
}

// Use the same Unicode simple-fold equivalence as EqualFold, including
// cycles with more than two spellings.
func foldPath(path string) string {
	return strings.Map(func(r rune) rune {
		smallest := r
		for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
			smallest = min(smallest, next)
		}
		return smallest
	}, path)
}

// Behind a changed volume the walk finds other files, not newer ones.
func (c *seedCheckpoint) volumeGap(name string) error {
	if c.reconcile.otherVolume == nil {
		c.reconcile.otherVolume = map[string]bool{}
	}
	for i, root := range c.roots {
		if rel, err := c.names.relative(root, c.names.liveKey(name)); err == nil && seedinventory.LocalPath(rel) {
			c.reconcile.otherVolume[fmt.Sprintf("path_%d", i)] = true
		}
	}
	return c.unknownPath(name)
}

func (c *seedCheckpoint) onOtherVolume(key, label string) bool {
	if len(c.reconcile.otherVolume) == 0 || label != "" {
		return c.reconcile.otherVolume[label]
	}
	for i, root := range c.roots {
		if rel, err := c.names.relative(root, key); err == nil && seedinventory.LocalPath(rel) && c.reconcile.otherVolume[fmt.Sprintf("path_%d", i)] {
			return true
		}
	}
	return false
}

// Rows of matchProtected after the gaps, in the order for equal names.
const (
	sliceFolder byte = 0x80 + iota
	sliceFile
	sliceLink
	sliceFailed // seen, but its content could not be read
	baseFolder
	baseFile
	baseLink
)

// leafAt is a file or link that other names can lie below.
type leafAt struct {
	name, folded  string
	link          bool
	found         bool // by this walk, so the folder of that name is gone
	content       bool // something below it stays
	folders       bool // entries of folders below it stay
	gap           string
	selectedBelow []string
}

// below tells whether name is content of a former folder in place of the
// leaf. A selected folder behind a link is not: an ordinary backup holds the
// link and the files of that folder.
func (l *leafAt) below(name string) bool {
	return strings.HasPrefix(name, l.name+string(os.PathSeparator)) &&
		!slices.ContainsFunc(l.selectedBelow, func(root string) bool { return startsAtRoot(name, root) && name[:len(root)] == root })
}

// matchProtected decides what stays of the previous part where a gap covers
// it. A file and something below it cannot be restored together:
//
//   - What this slice holds is certain. An old file goes if there is
//     something below its name now, and old content goes below a file or link,
//     unless a gap at that name or below it covers the content.
//   - Otherwise nothing tells which of the two is current. Not even the time
//     of upload does, because an entry that is reused keeps its first one.
//     Both stay, and the result names them. Entries of folders alone are no
//     content and go.
//
// Folded order differs from live order. Only when there are gaps, sort the
// slice and the previous part alongside them, then feed hits back into the
// raw-key join. Stable ties put the gaps ahead of all rows for the same key.
func (c *seedCheckpoint) matchProtected(ctx context.Context, base *baseSpool, old, current []SnapshotJunction) error {
	r := c.reconcile
	if r.folded == nil {
		return nil
	}
	query := func(key string, kind byte) error {
		return r.folded.Add(append(append(spoolKey(foldPath(key)), kind), key...))
	}
	for _, j := range current {
		if key := c.names.liveKey(junctionKey(j)); !c.onOtherVolume(key, "") {
			if err := query(key, sliceLink); err != nil {
				return err
			}
		}
	}
	entries := func(from *extsort.Sorter, entryKey func(SnapshotFile) string, add func(string, SnapshotFile, bool) error) error {
		return from.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, failed, err := decodeCheckpoint(row, entryKey)
			if err != nil {
				return err
			}
			return add(string(walkKey(row)), f, failed != 0)
		})
	}
	kindOf := func(f SnapshotFile, folder, file, link byte) byte {
		switch f.Kind {
		case KindDir:
			return folder
		case "":
			return file
		}
		return link
	}
	if err := entries(c.entries, c.names.entryKey, func(key string, f SnapshotFile, failed bool) error {
		if c.onOtherVolume(key, f.SeedRoot) {
			return nil
		}
		if failed {
			return query(key, sliceFailed)
		}
		return query(key, kindOf(f, sliceFolder, sliceFile, sliceLink))
	}); err != nil {
		return err
	}
	for _, j := range old {
		if key := c.names.liveKey(junctionKey(j)); !c.excluded(key, "") {
			if err := query(key, baseLink); err != nil {
				return err
			}
		}
	}
	if base != nil {
		if err := entries(base.entries, base.names.entryKey, func(key string, f SnapshotFile, _ bool) error {
			if c.changedRoots {
				f.SeedRoot = "" // as in merge
			}
			if c.excluded(key, f.SeedRoot) {
				return nil
			}
			return query(key, kindOf(f, baseFolder, baseFile, baseLink))
		}); err != nil {
			return err
		}
	}
	selected := make([]string, len(c.roots))
	for i, root := range c.roots {
		selected[i] = c.names.liveKey(root)
	}
	var leaves []*leafAt
	passed := func(l *leafAt) error {
		if l.content {
			r.both.add(l.name)
		} else if l.folders {
			// Not through mark, which would clean the separator away.
			return r.evidence.Add(append(spoolKey(l.name+string(os.PathSeparator)), onlyFolders))
		}
		return nil
	}
	var prefix, exact, skipped, skippedTree, unread, folder string
	err := r.folded.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		key := walkKey(row)
		if key == nil || len(row) < 5+len(key) {
			return errInvalidWalkRecord
		}
		name, kind, found := string(key), row[4+len(key)], string(row[5+len(key):])
		var err error
		leaves = slices.DeleteFunc(leaves, func(l *leafAt) bool {
			end := l.folded + string(os.PathSeparator)
			if name < end || strings.HasPrefix(name, end) {
				return false
			}
			err = errors.Join(err, passed(l))
			return true
		})
		if err != nil {
			return err
		}
		push := func(link, seen bool) {
			if slices.ContainsFunc(leaves, func(l *leafAt) bool { return l.name == found }) {
				return // overlapping folders name it more than once
			}
			l := &leafAt{name: found, folded: name, link: link, found: seen}
			if link {
				for _, root := range selected {
					if strings.HasPrefix(root, found+string(os.PathSeparator)) {
						l.selectedBelow = append(l.selectedBelow, root)
					}
				}
			}
			leaves = append(leaves, l)
		}
		switch kind {
		case unknownExact:
			exact = name
		case unknownPrefix:
			if prefix == "" || !strings.HasPrefix(name, prefix) {
				prefix = name
			}
			for _, l := range leaves {
				if strings.HasPrefix(name, l.folded+string(os.PathSeparator)) && (l.gap == "" || !strings.HasPrefix(name, l.gap)) {
					l.gap = name
				}
			}
		case skippedExact:
			skipped = name
		case skippedPrefix:
			if skippedTree == "" || !strings.HasPrefix(name, skippedTree) {
				skippedTree = name
			}
		case sliceFailed:
			unread = found
		case sliceFolder, sliceFile, sliceLink:
			leaves = slices.DeleteFunc(leaves, func(l *leafAt) bool {
				if l.found || !l.below(found) {
					return false
				}
				err = errors.Join(err, r.mark(l.name, settledPath))
				return true
			})
			if kind == sliceFolder {
				folder = found
			} else {
				push(kind == sliceLink, true)
			}
			return err
		case baseFolder, baseFile, baseLink:
			by := unknownExact
			gap := name == exact || prefix != "" && strings.HasPrefix(name, prefix)
			if name == skipped || skippedTree != "" && strings.HasPrefix(name, skippedTree) {
				by, gap = skippedExact, true
			}
			if !gap && found != unread || kind != baseFolder && found == folder {
				return nil // also when the folder of that name is there now
			}
			for _, l := range leaves {
				if l.name == found && l.found {
					return nil // replaced by its own name
				}
				// Without the volumes, the leaf can be in the place of a mount
				// point. Then both stay, and the result names them.
				if !r.volumesUnknown && l.found && l.below(found) && name != exact && (l.gap == "" || !strings.HasPrefix(name, l.gap)) {
					return nil
				}
			}
			for _, l := range leaves {
				if l.below(found) {
					l.content = l.content || kind != baseFolder
					l.folders = l.folders || kind == baseFolder
				}
			}
			if kind != baseFolder {
				// The walk saw a file whose old version stays.
				push(kind == baseLink && found != unread, found == unread)
			}
			if gap {
				return r.mark(found, by)
			}
		default:
			return errInvalidWalkRecord
		}
		return nil
	})
	for _, l := range leaves {
		err = errors.Join(err, passed(l))
	}
	return err
}

// A folder of the base whose lookup gave no answer may be a selected folder
// under another spelling. Its entries are neither reused nor deleted. If
// this slice holds an entry under any spelling that would name the same
// file, the older copy is replaced (were it another folder, it is no longer
// selected). Otherwise it stays, as under a gap. Group the names without
// regard to case. Ties put this slice ahead of the base.
func (c *seedCheckpoint) matchUnanswered(ctx context.Context, base *baseSpool, old, current []SnapshotJunction) (err error) {
	if c.names == nil || !c.names.unanswered {
		return nil
	}
	const held, heldTree, walked, prior = 0, 1, 2, 3
	rows := c.spool.New(c.sortBudget, walkLess)
	defer func() { err = errors.Join(err, rows.Close()) }()
	add := func(key string, kind byte) error {
		return rows.Add(append(append(spoolKey(foldPath(key)), kind), key...))
	}
	folders := slices.Clone(c.names.windowsRoots)
	hold := func(key string, dir bool) error {
		// The walk reports what a selected folder holds, not the folder. The
		// base can have a file of that name.
		folders = slices.DeleteFunc(folders, func(root string) bool {
			if len(key) == len(root) || !strings.HasPrefix(key, root) || !startsAtRoot(key, root) {
				return false
			}
			err = errors.Join(err, add(root, held))
			return true
		})
		if err != nil {
			return err
		}
		if err := add(key, held); err != nil || dir {
			return err
		}
		// Nothing can remain below a former folder that is now a file or link.
		return add(key+string(os.PathSeparator), heldTree)
	}
	query := func(key string) error {
		if len(c.names.unansweredRoots(key)) == 0 {
			return nil
		}
		return add(key, prior)
	}
	for _, j := range current {
		if err := hold(c.names.liveKey(junctionKey(j)), false); err != nil {
			return err
		}
	}
	if err := c.entries.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		f, failed, err := decodeCheckpoint(row, c.names.entryKey)
		if err != nil || failed != 0 {
			return err
		}
		return hold(string(walkKey(row)), f.Kind == KindDir)
	}); err != nil {
		return err
	}
	if err := c.reconcile.evidence.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		name := string(walkKey(row))
		if row[len(row)-1] == implicitDir {
			return hold(name, true)
		}
		return add(name, walked)
	}); err != nil {
		return err
	}
	for _, j := range old {
		if err := query(c.names.liveKey(junctionKey(j))); err != nil {
			return err
		}
	}
	if base != nil {
		if err := base.entries.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			key := walkKey(row)
			if key == nil {
				return errInvalidWalkRecord
			}
			return query(string(key))
		}); err != nil {
			return err
		}
	}
	// Keep the exact names of one group only: normally a single file.
	var group, tree string
	seen := map[string]byte{}
	anyHeld := false
	return rows.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		folded := string(walkKey(row))
		name, kind := string(row[5+len(folded):]), row[4+len(folded)]
		if folded != group {
			group, anyHeld = folded, false
			clear(seen)
		}
		switch kind {
		case held:
			seen[name], anyHeld = held, true
		case heldTree:
			if tree == "" || !strings.HasPrefix(folded, tree) {
				tree = folded
			}
		case walked:
			if _, ok := seen[name]; !ok {
				seen[name] = walked
			}
		case prior:
			replaced, waiting := false, false
			for _, root := range c.names.unansweredRoots(name) {
				if state, ok := seen[root+name[len(root):]]; ok {
					replaced = replaced || state == held
					waiting = waiting || state == walked
				}
			}
			// The walk saw a file of exactly this name, which waits for its
			// upload. A held name in another case is then a twin of it.
			if !waiting && (anyHeld || tree != "" && strings.HasPrefix(folded, tree)) {
				replaced = true
			}
			if replaced {
				return c.reconcile.mark(name, respelledPath)
			}
			return c.reconcile.mark(name, unansweredPath)
		}
		return nil
	})
}

// Report each folder once, as for any other gap.
func (c *seedCheckpoint) keptSpelling(key string) {
	old := key[:len(c.names.unansweredRoots(key)[0])]
	if c.reconcile.keptSpellings[old] {
		return
	}
	if c.reconcile.keptSpellings == nil {
		c.reconcile.keptSpellings = map[string]bool{}
	}
	c.reconcile.keptSpellings[strings.Clone(old)] = true
	c.unknownCount++
	if len(c.coverage.UnknownSubtrees) < coverageSampleLimit {
		c.coverage.UnknownSubtrees = append(c.coverage.UnknownSubtrees, strings.Clone(old))
	}
}

// Only a helper without inventory needs this heuristic. With recorded
// volumes, an ordinary emptied folder is a real deletion. Sort empty
// prefixes with base keys so memory stays bounded even for wide trees.
func (r *streamRun) checkEmptyDirs(ctx context.Context, rows *extsort.Sorter) error {
	if err := r.visitBaseRoots(ctx, func(_ int, _ string, f SnapshotFile) error {
		key := r.base.names.entryKey(f)
		if r.seed.excluded(key, f.SeedRoot) {
			return nil
		}
		return rows.Add(spoolKey(foldPath(key)))
	}); err != nil {
		return err
	}
	var prefix, path string
	return rows.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		key := walkKey(row)
		if key == nil {
			return errInvalidWalkRecord
		}
		if len(row) > 4+len(key) {
			prefix, path = string(key), string(row[4+len(key):])
			return nil
		}
		if path != "" && strings.HasPrefix(string(key), prefix) {
			if !r.seed.autoSlice() {
				r.recordScan(fmt.Errorf("empty listing for previously populated directory %s", path))
			}
			name := path
			path = ""
			return r.seed.unknownPath(name)
		}
		return nil
	})
}

func emptyDirRow(path string) []byte {
	return append(spoolKey(foldPath(path+string(os.PathSeparator))), path...)
}
