package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"iter"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

const selectionComplete = "selection_complete"

// Keep the evidence for absence separate from the committed entries. A
// positive walk match protects even an upload that never got admitted.
type seedReconcile struct {
	names                      *autoSelection
	emptyRoot                  string
	replacedRoots, both        namedSample
	keptSkipped                bool
	volumesUnknown             bool
	keptSpellings              map[string]bool // spellings without an answer that still have entries
	otherVolume                map[string]bool // labels of the folders with a changed volume in them
	volumes                    seedinventory.VolumeLog
	evidence, emission, folded *extsort.Sorter
	remaining                  int64
	pending                    bool
	entries, scanErrors        int
	protected                  int64
}

func (c *seedCheckpoint) startReconcile(dir *extsort.Dir, budget int, layout string) error {
	order := walkLess
	if c.autoSlice() {
		// A stable sort with equal keys preserves the ordinary emission order,
		// including across spill runs and overlapping roots.
		order = func(_, _ []byte) bool { return false }
	}
	c.reconcile = &seedReconcile{names: c.names, evidence: dir.New(joinSortBudget(budget), walkLess), emission: dir.New(joinSortBudget(budget), order)}
	root, release, err := lockInventoryLayout(c.state, layout)
	if err != nil {
		return err
	}
	return c.holdLayout(root, release)
}

// Both inventory and reconciliation keep the same pinned layout for
// the entire upload pass, including admission and crash recovery.
func (c *seedCheckpoint) holdLayout(root *os.Root, release func()) error {
	crashes, err := openSeedCrashesWithReplay(root, c.replay)
	if err != nil {
		release()
		return errors.Join(err, root.Close())
	}
	c.crashes = crashes
	c.closeCrashes = func() error {
		err := crashes.close()
		release()
		return errors.Join(err, root.Close())
	}
	return nil
}

const (
	absentPath     byte = iota
	unansweredPath      // absent, but under a folder name without an answer
	walkedPath
	implicitDir
	unknownExact
	unknownPrefix
	skippedExact
	skippedPrefix
	respelledPath // the slice holds it under the selected name of its folder
	settledPath   // an old file or link, but this slice holds something below it
	onlyFolders   // below a file that stays, there are only entries of folders
)

func (r *seedReconcile) mark(name string, kind byte) error {
	return r.evidence.Add(append(spoolKey(r.names.liveKey(name)), kind))
}

func (c *seedCheckpoint) unknownPath(name string) error {
	c.unknownCount++
	if len(c.coverage.UnknownSubtrees) < coverageSampleLimit {
		c.coverage.UnknownSubtrees = append(c.coverage.UnknownSubtrees, name)
	}
	return c.protectPath(name, false)
}

func (c *seedCheckpoint) protectPath(name string, skipped bool) error {
	r := c.reconcile
	if r.folded == nil {
		r.folded = c.spool.New(c.sortBudget, walkLess)
	}
	exact, descendants := unknownExact, unknownPrefix
	if skipped && c.autoSlice() {
		exact, descendants = skippedExact, skippedPrefix
	}
	name = foldPath(name)
	if err := r.folded.Add(append(spoolKey(name), exact)); err != nil {
		return err
	}
	// Descendants form one contiguous interval only AFTER the separator.
	prefix := strings.TrimSuffix(name, string(os.PathSeparator)) + string(os.PathSeparator)
	return r.folded.Add(append(spoolKey(prefix), descendants))
}

// Base entries and evidence use the same raw live-key order. Retain the
// outermost active failed listing and one lookahead, even for millions of
// unknown paths. Never make deletion depend on the bounded report sample.
func (r *seedReconcile) presence(ctx context.Context) (func(string) (byte, error), func()) {
	var readErr error
	next, stop := iter.Pull(func(yield func([]byte) bool) {
		readErr = r.evidence.Drain(func(row []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			if walkKey(row) == nil || len(row) != 5+len(walkKey(row)) {
				return errInvalidWalkRecord
			}
			if !yield(row) {
				return errBackupStopped
			}
			return nil
		})
	})
	row, ok := next()
	var exact, prefix, file string // folder entries below file do not stay
	var kind byte
	return func(key string) (byte, error) {
		for ok && string(walkKey(row)) <= key {
			name := string(walkKey(row))
			if row[len(row)-1] == onlyFolders {
				file = name
				row, ok = next()
				continue
			}
			if exact != name {
				exact, kind = name, absentPath
			}
			// matchUnanswered marks after the walk. A name that the walk itself
			// saw is a selected file of its own, even beside such a twin.
			if found := row[len(row)-1]; found != respelledPath || kind == absentPath {
				kind = max(kind, found)
			}
			if kind == unknownPrefix && (prefix == "" || !strings.HasPrefix(name, prefix)) {
				prefix = name
			}
			row, ok = next()
		}
		if prefix != "" && strings.HasPrefix(key, prefix) {
			return unknownPrefix, readErr
		}
		if key == exact {
			if file != "" && strings.HasPrefix(key, file) {
				return settledPath, readErr
			}
			return kind, readErr
		}
		return absentPath, readErr
	}, stop
}

// Only older junctions whose listing failed survive a complete walk.
// The current walk supplies replacements in the ordinary junction array.
// An interrupted walk drops only those it already found under another name.
func (r *seedReconcile) unknownJunctions(ctx context.Context, old []SnapshotJunction, complete bool) ([]SnapshotJunction, error) {
	if len(old) == 0 {
		return nil, nil
	}
	sorted := slices.Clone(old)
	slices.SortFunc(sorted, func(a, b SnapshotJunction) int {
		return strings.Compare(r.names.liveKey(junctionKey(a)), r.names.liveKey(junctionKey(b)))
	})
	lookup, stop := r.presence(ctx)
	defer stop()
	out := sorted[:0]
	for _, j := range sorted {
		kind, err := lookup(r.names.liveKey(junctionKey(j)))
		if err != nil {
			return nil, err
		}
		if kind == unknownExact || kind == unknownPrefix || kind == skippedExact || kind == unansweredPath || !complete && kind != respelledPath {
			out = append(out, j)
		}
	}
	return out, nil
}

// A closing slice has a fresh walk label for every current entry. A
// pre-seeding carry under an unknown subtree may predate those labels.
func (c *seedCheckpoint) stageClosing(f SnapshotFile) error {
	key := c.names.entryKey(f)
	// By the configured strings, so that the entries keep the order they have
	// always had. `C:` matches nothing here, which leaves them by live name.
	for i, root := range c.selection {
		label := fmt.Sprintf("path_%d", i)
		if f.SeedRoot != "" && f.SeedRoot != label {
			continue
		}
		rel, err := c.names.relative(root, key)
		if err != nil || !seedinventory.LocalPath(rel) {
			continue
		}
		if rel == "." {
			rel = filepath.Base(key)
		}
		key = label + "/" + filepath.ToSlash(rel)
		break
	}
	raw, err := json.Marshal(f)
	if err != nil {
		return err
	}
	return c.reconcile.emission.Add(append(spoolKey(key), raw...))
}

func (r *seedReconcile) emit(ctx context.Context, sink *manifestSink) error {
	return r.emission.Drain(func(row []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		var f SnapshotFile
		if err := json.Unmarshal(row[4+len(walkKey(row)):], &f); err != nil {
			return err
		}
		return sink.Append(f)
	})
}
