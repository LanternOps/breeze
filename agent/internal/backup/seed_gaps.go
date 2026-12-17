package backup

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

// A fresh helper can infer the kind, but not the volume, from the base.
func (r *streamRun) reconcileRoots(ctx context.Context, paths []string) (map[int]seedinventory.RootIdentity, error) {
	if r.seed.crashes == nil {
		return nil, nil
	}
	checks, err := seedinventory.RootIdentities(r.seed.crashes.dir, paths)
	if err != nil || len(checks) == len(paths) || r.base == nil {
		return checks, err
	}
	err = r.visitBaseRoots(ctx, func(i int, rel string, f SnapshotFile) error {
		if _, ok := checks[i]; !ok {
			checks[i] = seedinventory.RootIdentity{File: rel == "." && f.Kind != KindDir}
		}
		return nil
	})
	return checks, err
}

// Visit every base ordinal, including duplicates and tainted entries.
// This extra pass is only needed for empty roots or missing local inventory.
func (r *streamRun) visitBaseRoots(ctx context.Context, visit func(int, string, SnapshotFile) error) error {
	return r.base.entries.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		f, _, err := decodeCheckpoint(row)
		if err != nil {
			return err
		}
		key := journalEntryKey(f)
		for i, root := range r.seed.roots {
			if f.SeedRoot != "" && f.SeedRoot != fmt.Sprintf("path_%d", i) {
				continue
			}
			rel, err := filepath.Rel(root, key)
			if err == nil && filepath.IsLocal(rel) {
				if err := visit(i, rel, f); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

// An empty selection can be an unmounted share. Ignore intentional
// exclusions and report at most one failed listing per configured root.
func (r *streamRun) checkEmptyRoots(ctx context.Context, empty map[int]bool) error {
	return r.visitBaseRoots(ctx, func(i int, _ string, f SnapshotFile) error {
		if !empty[i] || r.seed.excluded(journalEntryKey(f), f.SeedRoot) {
			return nil
		}
		delete(empty, i)
		root := cleanBackupRoot(r.seed.roots[i])
		r.recordScan(fmt.Errorf("empty listing for previously populated backup root %s", root))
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

// Folded order differs from live order. Only when there are gaps, sort
// queries alongside the gaps, then feed hits back into the raw-key join.
// Stable ties put all markers ahead of queries for the same key.
func (c *seedCheckpoint) matchProtected(ctx context.Context, base *baseSpool, junctions []SnapshotJunction) error {
	r := c.reconcile
	if r.folded == nil {
		return nil
	}
	query := func(key string) error {
		return r.folded.Add(append(append(spoolKey(foldPath(key)), walkedPath), key...))
	}
	for _, j := range junctions {
		if err := query(junctionKey(j)); err != nil {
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
	var prefix, exact string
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
				prefix = name
			}
		case walkedPath:
			if name == exact || prefix != "" && strings.HasPrefix(name, prefix) {
				return r.mark(string(row[5+len(key):]), unknownExact)
			}
		default:
			return errInvalidWalkRecord
		}
		return nil
	})
}
