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
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// A fresh helper can infer the kind, but not the volume, from the base.
func (r *streamRun) reconcileRoots(ctx context.Context, paths []string) (map[int]seedinventory.RootIdentity, error) {
	if r.seed.crashes == nil {
		return nil, nil
	}
	stat := r.mountStat
	if stat == nil {
		stat = os.Lstat
	}
	checks, err := seedinventory.RootIdentities(ctx, r.seed.crashes.dir, paths, stat, func(path string, cause error) error {
		live := livePathForVSS(path, r.shadows)
		r.recordScan(fmt.Errorf("unverified seed mount %s: %w", live, cause))
		return r.seed.volumeGap(live)
	})
	if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
		return nil, errBackupStopped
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
		if err == nil && filepath.IsLocal(rel) {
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
	inside := func(key, label string) {
		if r.seed.excluded(key, label) {
			return
		}
		for i := range leaves {
			if rel, err := names.relative(r.seed.roots[i], key); err == nil && rel != "." && filepath.IsLocal(rel) {
				found.kept[i] = true
			}
		}
	}
	if r.base != nil && len(leaves) > 0 {
		for _, j := range r.base.metadata.Junctions {
			inside(names.liveKey(junctionKey(j)), "")
		}
		if err := r.base.entries.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, _, err := decodeCheckpoint(row, r.base.names.entryKey)
			if err == nil {
				inside(string(walkKey(row)), f.SeedRoot)
			}
			return err
		}); err != nil {
			return found, err
		}
	}
	for i, leaf := range leaves {
		switch {
		case found.kept[i]:
			found.leaves = append(found.leaves, leaf)
		case leaf == cleanBackupRoot(paths[i]):
			checks[i] = seedinventory.RootIdentity{File: true}
		default:
			found.gone[i] = true
		}
	}
	for i, leaf := range files {
		// A leaf that is left out for a folder does not stand against the old copy.
		found.gone[i] = !found.leaf(leaf) && r.walks(leaf, paths)
	}
	return found, nil
}

// walks reports whether the walk of any selected folder takes the file at
// path. The walk does not follow links, not even a selected one.
func (r *streamRun) walks(path string, paths []string) bool {
	return slices.ContainsFunc(paths, func(root string) bool {
		root = cleanBackupRoot(root)
		rel, err := filepath.Rel(root, path)
		if err != nil || !filepath.IsLocal(rel) {
			return false
		}
		if rel == "." {
			return !r.seed.exclude.matches(filepath.Base(path))
		}
		for ; rel != "."; rel = filepath.Dir(rel) {
			if r.seed.exclude.matches(filepath.ToSlash(rel)) {
				return false
			}
			info, err := os.Lstat(cleanBackupRoot(filepath.Join(root, filepath.Dir(rel))))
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
	if info, err := os.Lstat(path); err == nil {
		if info.IsDir() {
			return ""
		}
		return path
	}
	for parent := filepath.Dir(path); parent != path; path, parent = parent, filepath.Dir(parent) {
		if info, err := os.Lstat(parent); err == nil {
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
		one, err := os.Lstat(path)
		if err != nil {
			return false
		}
		two, err := os.Lstat(leaf)
		return err == nil && os.SameFile(one, two)
	})
}

func (r *streamRun) keepReplacedRoot(i int) error {
	root := cleanBackupRoot(r.seed.roots[i])
	if r.seed.reconcile.replacedRoot == "" {
		r.seed.reconcile.replacedRoot = root
	}
	r.recordScan(errors.New(replacedRootWarning(root)))
	return r.seed.unknownPath(root)
}

func replacedRootWarning(root string) string {
	return fmt.Sprintf("The selected folder %s is no longer a folder. Breeze kept its files from the previous backup and did not back up what replaced it. Check that the folder is available before the next backup.", root)
}

const keptSpellingWarning = "Breeze could not check whether a selected folder is the same folder as in the last complete backup. Breeze kept the earlier versions of files that it did not find. Check that the selected folders are available before the next backup."

// The previous content that a closing backup kept without seeing it in the
// source. One example each is enough, whatever the share of other files.
func (r *seedReconcile) keptWarnings() []string {
	var kept []string
	if r.emptyRoot != "" {
		kept = append(kept, emptyRootWarning(r.emptyRoot))
	}
	if r.replacedRoot != "" {
		kept = append(kept, replacedRootWarning(r.replacedRoot))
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

// A selected folder can lie inside another one that could not be compared and
// keeps its old content. What the walk of the inner one finds is certain, as
// if it were selected alone. Old content that is above or below a file from
// there cannot be restored beside it and does not stay.
//
// Only a folder inside another one can be covered by a gap above it.
func (c *seedCheckpoint) findInnerRoots() {
	c.reconcile.inner = map[string]bool{}
	for i, root := range c.roots {
		if slices.ContainsFunc(c.roots, func(other string) bool {
			rel, err := c.names.relative(other, c.names.liveKey(root))
			return err == nil && rel != "." && filepath.IsLocal(rel)
		}) {
			c.reconcile.inner[fmt.Sprintf("path_%d", i)] = true
		}
	}
}

// Behind a changed volume the walk finds other files, not newer ones.
func (c *seedCheckpoint) volumeGap(name string) error {
	for i, root := range c.roots {
		if rel, err := c.names.relative(root, c.names.liveKey(name)); err == nil && filepath.IsLocal(rel) {
			delete(c.reconcile.inner, fmt.Sprintf("path_%d", i))
		}
	}
	return c.unknownPath(name)
}

func (c *seedCheckpoint) markInnerFile(f backupFile) error {
	r := c.reconcile
	label, _, _ := strings.Cut(f.snapshotPath, "/")
	if f.kind != "" || r.folded == nil || !r.inner[label] {
		return nil
	}
	key := c.names.liveKey(journalLookupKey(f))
	return r.folded.Add(append(append(spoolKey(foldPath(key)), innerFile), key...))
}

// Folded order differs from live order. Only when there are gaps, sort
// queries alongside the gaps, then feed hits back into the raw-key join.
// Stable ties put all markers ahead of queries for the same key.
func (c *seedCheckpoint) matchProtected(ctx context.Context, base *baseSpool, junctions []SnapshotJunction) error {
	r := c.reconcile
	if r.folded == nil {
		return nil
	}
	query := func(key string, kind byte) error {
		return r.folded.Add(append(append(spoolKey(foldPath(key)), kind), key...))
	}
	for _, j := range junctions {
		if err := query(c.names.liveKey(junctionKey(j)), walkedPath); err != nil {
			return err
		}
	}
	if base != nil {
		if err := base.entries.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, _, err := decodeCheckpoint(row, base.names.entryKey)
			if err != nil {
				return err
			}
			kind := walkedPath
			if f.Kind == "" {
				kind = aboveKept
			}
			return query(string(walkKey(row)), kind)
		}); err != nil {
			return err
		}
	}
	// An unfinished part can hold an old file and content below it. If a gap
	// covers both, the content stays, as below a folder that became a file.
	// These are the files that stay so far and can have content further on.
	var files []string
	keep := func(name string, kind, by byte) error {
		for len(files) > 0 {
			last := files[len(files)-1] + string(os.PathSeparator)
			if strings.HasPrefix(name, last) {
				if err := r.mark(files[len(files)-1], aboveKept); err != nil {
					return err
				}
			} else if foldPath(name) < foldPath(last) {
				break
			}
			files = files[:len(files)-1]
		}
		if kind == aboveKept {
			files = append(files, name)
		}
		return r.mark(name, by)
	}
	var prefix, second, exact, skipped, skippedTree string // second is a gap inside prefix
	return r.folded.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		key := walkKey(row)
		if key == nil || len(row) < 5+len(key) {
			return errInvalidWalkRecord
		}
		name := string(key)
		switch row[4+len(key)] {
		case unknownExact:
			exact = name
		case unknownPrefix:
			if prefix == "" || !strings.HasPrefix(name, prefix) {
				prefix, second = name, ""
			} else if name != prefix && (second == "" || !strings.HasPrefix(name, second)) {
				second = name
			}
		case skippedExact:
			skipped = name
		case skippedPrefix:
			if skippedTree == "" || !strings.HasPrefix(name, skippedTree) {
				skippedTree = name
			}
		case walkedPath, aboveKept:
			found, kind := string(row[5+len(key):]), row[4+len(key)]
			if name == skipped || skippedTree != "" && strings.HasPrefix(name, skippedTree) {
				return keep(found, kind, skippedExact)
			}
			if name == exact || second != "" && strings.HasPrefix(name, second) {
				return keep(found, kind, unknownExact)
			}
			if prefix != "" && strings.HasPrefix(name, prefix) {
				return keep(found, kind, keptPath)
			}
		case innerFile:
			if prefix != "" && strings.HasPrefix(name, prefix) {
				// Not through mark, which would clean the separator away.
				return r.evidence.Add(append(spoolKey(string(row[5+len(key):])+string(os.PathSeparator)), innerFile))
			}
		default:
			return errInvalidWalkRecord
		}
		return nil
	})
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
		if kind := row[len(row)-1]; kind == implicitDir || kind == innerDir {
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
