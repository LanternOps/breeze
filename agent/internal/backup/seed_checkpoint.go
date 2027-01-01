package backup

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"iter"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

const checkpointKind = "seed_checkpoint"
const coverageSampleLimit = 2000

// SeedCoverage is part of the attested manifest. Arrays are bounded samples.
type SeedCoverage struct {
	// Continuations no longer carry AutoSlice. Keep the origin on each
	// intermediate manifest so a fresh helper can apply the same vault rule.
	FromCompleteBase      bool              `json:"fromCompleteBase,omitempty"`
	SeriesID              *string           `json:"seriesId"`
	Ordinal               int               `json:"ordinal"`
	CaptureStartedAt      time.Time         `json:"captureStartedAt"`
	CaptureEndedAt        time.Time         `json:"captureEndedAt"`
	CutoffAt              *time.Time        `json:"cutoffAt,omitempty"`
	InventoryComplete     bool              `json:"inventoryComplete"`
	PendingRoots          []string          `json:"pendingRoots"`
	PendingRootsTruncated bool              `json:"pendingRootsTruncated"`
	UnknownSubtrees       []string          `json:"unknownSubtrees"`
	RootViews             map[string]string `json:"rootViews"`
	Outstanding           []SeedOutstanding `json:"outstanding"`
}

// IsLaterCheckpoint identifies an intermediate part of a later backup.
// First-backup parts and older manifests keep their usual vault behavior.
func (s *Snapshot) IsLaterCheckpoint() bool {
	return s != nil && s.CoverageKind == checkpointKind && s.Coverage != nil && s.Coverage.FromCompleteBase
}

type SeedOutstanding struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type seedOutcomes struct{ Carried, Replaced, DroppedByFilter, DroppedDeleted int64 }

type seedCheckpoint struct {
	names                 *autoSelection
	permissionRows        *extsort.Sorter
	permissions           *sdTable
	missingPriorSD        bool
	keptSD, mergeOverflow int

	spool        *extsort.Dir
	sortBudget   int
	reconcile    *seedReconcile
	dispatch     *seedDispatch
	crashes      *seedCrashes
	replay       *journalSpool
	closeCrashes func() error
	state        *os.Root
	entries      *extsort.Sorter
	selection    []string // the configured paths, for what an earlier manifest recorded
	roots        []string // where they are walked live
	changedRoots bool
	liveRoots    map[string]string
	pendingSeen  map[string]struct{}
	exclude      *excludeMatcher
	outcomes     seedOutcomes
	coverage     SeedCoverage
	committed    int
	stop         error

	held           []heldUpload    // put off to the end of the slice, bounded
	lastTries      bool            // the end is reached
	lead           string          // the file that was put off and now goes first
	longest        time.Duration   // the most time a file got in any slice so far
	lastStored     bool            // the latest upload was a last try and succeeded
	cut            *backupFile     // the last try that the end of the whole run cut off
	named          map[string]bool // files that ran out of time and are outstanding in this slice
	whole          time.Duration   // the time of this closing part, 0 in any other
	skips          int             // large files it had too little time for
	outstandingWhy string          // the reason of the latest outstanding file

	// Full counts, independent of the bounded manifest samples.
	budgetDeferred                 int
	inventoried, inventoryBytes    int64
	filesCoveredOnly               int64
	unknownCount, outstandingCount int64
}

func newSeedCheckpoint(dir *extsort.Dir, budget int, selection, excludes []string) *seedCheckpoint {
	roots, _ := walkRoots(selection, nil)
	c := &seedCheckpoint{spool: dir, sortBudget: joinSortBudget(budget), entries: dir.New(joinSortBudget(budget), checkpointLess), selection: selection, roots: roots, exclude: newExcludeMatcher(excludes)}
	c.coverage = SeedCoverage{RootViews: map[string]string{}, PendingRoots: []string{}, UnknownSubtrees: []string{}, Outstanding: []SeedOutstanding{}}
	c.pendingSeen = make(map[string]struct{})
	c.liveRoots = make(map[string]string, len(roots))
	for i, root := range roots {
		label := fmt.Sprintf("path_%d", i)
		c.coverage.RootViews[label] = "shadow"
		c.liveRoots[label] = root
	}
	return c
}

func seedBudgetStop(err error) bool {
	return errors.Is(err, providers.ErrSeedCallsLimit) || errors.Is(err, providers.ErrSeedObjectsLimit)
}

// Both inputs use a length-prefixed live key, ordinal, length-prefixed
// object key and JSON. Never sort by escaped JSON or by a VSS device name.
func checkpointLess(a, b []byte) bool {
	ka, kb := walkKey(a), walkKey(b)
	if !bytes.Equal(ka, kb) {
		return bytes.Compare(ka, kb) < 0
	}
	return bytes.Compare(walkKey(a[12+len(ka):]), walkKey(b[12+len(kb):])) < 0
}

func decodeCheckpoint(record []byte, entryKey func(SnapshotFile) string) (SnapshotFile, uint64, error) {
	var f SnapshotFile
	key := walkKey(record)
	if key == nil || len(record) < 12+len(key) {
		return f, 0, errInvalidWalkRecord
	}
	n := walkOrder.Uint64(record[4+len(key):])
	tail := record[12+len(key):]
	obj := walkKey(tail)
	if obj == nil {
		return f, 0, errInvalidWalkRecord
	}
	if err := json.Unmarshal(tail[4+len(obj):], &f); err != nil {
		return f, 0, err
	}
	if len(key) == 0 || string(obj) != f.BackupPath || string(key) != entryKey(f) {
		return f, 0, errInvalidWalkRecord
	}
	return f, n, nil
}

// Failed attempts participate only in incomplete-path accounting. They
// cannot displace an entry, even if they sort before a successful retry.
func (c *seedCheckpoint) add(f SnapshotFile, failed bool) error {
	raw, err := json.Marshal(f)
	if err != nil {
		return err
	}
	var flag uint64
	if failed || f.HasContent() && f.BackupPath == "" {
		flag = 1
	} else {
		c.committed++
	}
	if c.autoSlice() && flag == 0 {
		// Keep successful entries in commit order until the final worker
		// settles. The closing-slice emission spool is unused by a trial.
		return c.reconcile.emission.Add(raw)
	}
	return c.addCheckpointRow(f, raw, flag)
}

func (c *seedCheckpoint) addCheckpointRow(f SnapshotFile, raw []byte, flag uint64) error {
	record := walkOrder.AppendUint64(spoolKey(c.names.entryKey(f)), flag)
	record = append(record, spoolKey(f.BackupPath)...)
	return c.entries.Add(append(record, raw...))
}

// Replay exactly once. Only an overflow needs a live-key sort and
// reconciliation. Never remap current descriptor slots on a fit.
func (c *seedCheckpoint) replayTrial(ctx context.Context, fit bool, emit func(SnapshotFile) error) error {
	return c.reconcile.emission.Drain(func(raw []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		var f SnapshotFile
		if err := json.Unmarshal(raw, &f); err != nil {
			return err
		}
		if fit {
			f.stripSeedMetadata()
			return emit(f)
		}
		return c.addCheckpointRow(f, raw, 0)
	})
}

// Older manifests have no explicit root. With overlapping roots, drop
// an ambiguous carry only if every possible membership is excluded.
func (c *seedCheckpoint) excluded(key, label string) bool {
	if neverBackedUp(key) {
		return true // held by a part that an earlier agent made
	}
	if c.exclude == nil && !c.changedRoots {
		return false
	}
	matched := false
	for i, root := range c.roots {
		if !c.changedRoots && label != "" && label != fmt.Sprintf("path_%d", i) {
			continue
		}
		rel, err := c.names.relative(root, key)
		if err != nil || !seedinventory.LocalPath(rel) {
			continue
		}
		if c.exclude == nil {
			return false
		}
		if rel == "." {
			rel = filepath.Base(key)
		}
		rel = filepath.ToSlash(rel)
		for rel != "." && !c.exclude.matches(rel) {
			parent := path.Dir(rel)
			if parent == rel {
				return false
			}
			rel = parent
		}
		if rel == "." {
			return false
		}
		matched = true
	}
	// Removing a root is an intentional filter, even when an unknown
	// subtree would otherwise protect a similarly spelled path.
	return matched || c.changedRoots
}

func junctionKey(j SnapshotJunction) string {
	if j.OriginalPath != "" {
		return j.OriginalPath
	}
	return j.SourcePath
}

func (c *seedCheckpoint) junctions(old, current []SnapshotJunction) []SnapshotJunction {
	all := append(slices.Clone(old), current...)
	slices.SortStableFunc(all, func(a, b SnapshotJunction) int {
		return strings.Compare(c.names.liveKey(junctionKey(a)), c.names.liveKey(junctionKey(b)))
	})
	out := all[:0]
	for _, j := range all {
		key := c.names.liveKey(junctionKey(j))
		if c.excluded(key, "") {
			continue
		}
		if len(out) > 0 && c.names.liveKey(junctionKey(out[len(out)-1])) == key {
			out[len(out)-1] = j
		} else {
			out = append(out, j)
		}
	}
	return out
}

// A seed skips covered names before upload decisions. Join the walk's
// current permissions back to unchanged carries by live path, including
// across VSS sessions. Spill paths and slots, never a map per file.
func (c *seedCheckpoint) recordPermissions(f backupFile) error {
	row := backupFile{snapshotPath: c.names.liveKey(journalLookupKey(f)), kind: f.kind, size: f.size, modTime: f.modTime}
	// The unsigned walk ordinal represents sdOverflow as all ones.
	raw, err := encodeWalkRecord(row, uint64(c.permissions.index(f.sd)))
	if err != nil {
		return err
	}
	return c.permissionRows.Add(raw)
}

func (c *seedCheckpoint) drainPermissions(visit func(SnapshotFile) error) error {
	return c.permissionRows.Drain(func(raw []byte) error {
		row, slot, err := decodeWalkRecord(raw)
		if err != nil || slot != ^uint64(0) && slot > uint64(len(c.permissions.blobs)) {
			return errInvalidWalkRecord
		}
		return visit(SnapshotFile{SourcePath: row.snapshotPath, Kind: row.kind, Size: row.size, ModTime: row.modTime, SDIndex: int(slot)})
	})
}

func sameOwner(a, b *FileOwner) bool {
	return a == b || a != nil && b != nil && *a == *b
}

func samePathUsers(a, b *PathUsers) bool {
	return a == b || a != nil && b != nil && a.Unknown == b.Unknown && slices.Equal(a.UIDs, b.UIDs)
}

// Match restore metadata, independent of shadow paths and descriptor table order.
// A fresh object with the same digest also represents the same file contents.
func sameReconcileEntry(old, f SnapshotFile, prior, merged []string) bool {
	if old.Kind != f.Kind || old.LinkTarget != f.LinkTarget || old.Size != f.Size ||
		!old.ModTime.Equal(f.ModTime) || old.Mode != f.Mode || old.ModeBits != f.ModeBits ||
		old.WinAttrs != f.WinAttrs || old.Volatile != f.Volatile || old.Placeholder != f.Placeholder ||
		old.Checksum != f.Checksum || old.BackupPath != f.BackupPath && f.Checksum == "" {
		return false
	}
	if !sameOwner(old.Owner, f.Owner) || !samePathUsers(old.PathUsers, f.PathUsers) {
		return false
	}
	if old.SDIndex <= 0 || f.SDIndex <= 0 {
		return old.SDIndex == f.SDIndex
	}
	return old.SDIndex <= len(prior) && f.SDIndex <= len(merged) && prior[old.SDIndex-1] == merged[f.SDIndex-1]
}

func (c *seedCheckpoint) merge(ctx context.Context, base *baseSpool, s *Snapshot, slice *sdTable, sink *manifestSink, result *streamResult) (err error) {
	var prior Snapshot
	if base != nil {
		if !base.checkpoint || base.metadata == nil {
			return errors.New("base_unavailable: missing checkpoint metadata")
		}
		prior = *base.metadata
	}
	var lookup func(string) (byte, error)
	if complete := c.coverage.InventoryComplete; c.reconcile != nil && (complete || c.names != nil && c.names.unanswered) {
		if err := c.matchUnanswered(ctx, base, prior.Junctions, s.Junctions); err != nil {
			return err
		}
		if complete {
			if err := c.matchProtected(ctx, base, prior.Junctions, s.Junctions); err != nil {
				return err
			}
		}
		prior.Junctions, err = c.reconcile.unknownJunctions(ctx, prior.Junctions, complete)
		if err != nil {
			return err
		}
		var done func()
		lookup, done = c.reconcile.presence(ctx)
		defer done()
	}
	s.Junctions = c.junctions(prior.Junctions, s.Junctions)
	s.CoverageKind, s.Coverage = checkpointKind, &c.coverage
	closing := c.reconcile != nil && c.coverage.InventoryComplete && c.stop == nil && !c.reconcile.pending
	if closing {
		s.CoverageKind = selectionComplete
	} else {
		c.coverage.FromCompleteBase = c.autoSlice() || prior.IsLaterCheckpoint()
	}
	var current func(string) (*SnapshotFile, error)
	if c.permissionRows != nil {
		var done func(*error)
		current, done = orderedMatch(ctx, c.drainPermissions, journalEntryKey)
		defer done(&err)
	}
	// Walk join, slice and merged tables can hold 3 x 32 MiB raw.
	// With capped prior and output base64 tables (up to 42.84 MiB each),
	// descriptor payload stays below 182 MiB, excluding container overhead,
	// transient encoding buffers and the per-entry slots in the walk spool.
	table := newFileSDTable()
	var merged []string
	var replacement SnapshotFile
	emit := func(f SnapshotFile, carried bool, previous *SnapshotFile) error {
		kept := false
		source := slice
		if carried {
			source = nil
		}
		if carried && current != nil {
			row, err := current(c.names.entryKey(f))
			if err != nil {
				return err
			}
			// Never attach permissions from a replacement to older content.
			if row != nil && row.Kind == f.Kind && (f.Kind == KindDir || row.Size == f.Size && row.ModTime.Equal(f.ModTime)) {
				if row.SDIndex > 0 {
					source = c.permissions
					f.SDIndex = row.SDIndex
				} else if f.SDIndex > 0 {
					kept = true
				} else if row.SDIndex == sdOverflow {
					f.SDIndex = sdOverflow
				}
			}
		}
		// Reconcile emits unchanged references as slice rows, not carries.
		if previous != nil && f.SDIndex <= 0 && previous.SDIndex != 0 && f.Kind == previous.Kind &&
			(f.Kind == KindDir || f.BackupPath == previous.BackupPath && f.Size == previous.Size && f.ModTime.Equal(previous.ModTime)) {
			source = nil
			f.SDIndex = previous.SDIndex
			if f.SDIndex > 0 {
				kept = true
			}
		}
		if source == nil && f.SDIndex == 0 && (f.HasContent() || f.Kind == KindDir) {
			c.missingPriorSD = true
		}
		if f.SDIndex != 0 && f.SDIndex != sdOverflow {
			i := f.SDIndex - 1
			var sd []byte
			if source == nil {
				if i < 0 || i >= len(prior.SecurityDescriptors) {
					return errors.New("invalid carried descriptor index")
				}
				var err error
				sd, err = base64.StdEncoding.DecodeString(prior.SecurityDescriptors[i])
				if err != nil || len(sd) == 0 {
					return errors.New("invalid carried descriptor")
				}
			} else {
				if i < 0 || i >= len(source.blobs) {
					return errors.New("invalid slice descriptor index")
				}
				sd = source.blobs[i]
			}
			f.SDIndex = table.index(sd)
			// Encode each new slot once for both comparison and manifest output.
			if f.SDIndex > len(merged) {
				merged = append(merged, base64.StdEncoding.EncodeToString(sd))
			}
			if kept && f.SDIndex > 0 {
				c.keptSD++
			}
		}
		replacement = f
		if result.observe != nil {
			result.observe(f)
		}
		if f.CapturedLive || f.SourcePath == journalEntryKey(f) {
			if _, known := c.coverage.RootViews[f.SeedRoot]; known {
				c.coverage.RootViews[f.SeedRoot] = "live"
			} else {
				for i, root := range c.roots {
					if rel, err := c.names.relative(root, c.names.entryKey(f)); err == nil && seedinventory.LocalPath(rel) {
						c.coverage.RootViews[fmt.Sprintf("path_%d", i)] = "live"
					}
				}
			}
		}
		if f.Volatile {
			s.VolatileFiles++
		}
		if snapshotNeedsFidelityFormat([]SnapshotFile{f}) {
			s.FormatVersion = manifestFormatFidelity
		}
		if f.HasContent() && isReferenceEntry(f, s.ID) {
			result.references++
			result.referencedBytes += f.Size
		}
		if f.Kind != KindDir {
			c.filesCoveredOnly++
		}
		s.Size += f.Size
		if c.reconcile != nil && !carried {
			c.reconcile.protected += f.Size
		}
		if closing {
			return c.stageClosing(f)
		}
		return sink.Append(f)
	}

	// Pull just one base row ahead. Drain every ordinal, including duplicates
	// and entries that ordinary incremental dedupe would omit as tainted.
	var readErr error
	var tainted bool
	var heldKey string
	next, stop := iter.Pull(func(yield func(SnapshotFile) bool) {
		if base == nil {
			return
		}
		readErr = base.entries.Drain(func(raw []byte) error {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			f, n, err := decodeCheckpoint(raw, c.names.entryKey)
			if err != nil {
				return err
			}
			if n >= base.count {
				return errInvalidWalkRecord
			}
			if c.changedRoots {
				// Old positional labels no longer describe membership.
				f.SeedRoot = ""
			}
			// Filter before matching so even a run of excluded duplicates
			// cannot hide a new entry or suppress its incomplete record.
			heldKey = string(walkKey(raw))
			if c.excluded(heldKey, f.SeedRoot) {
				c.outcomes.DroppedByFilter++
				return nil
			}
			tainted = base.tainted.has(n)
			if !yield(f) {
				return errBackupStopped
			}
			return nil
		})
	})
	defer stop()
	held, ok := next()
	var replaced string
	advance := func() error {
		key := heldKey
		kind := walkedPath
		if lookup != nil {
			var err error
			kind, err = lookup(key)
			if err != nil {
				return err
			}
			if !c.coverage.InventoryComplete && kind != respelledPath {
				kind = walkedPath
			}
		}
		switch {
		case key == replaced && replaced != "" && c.reconcile != nil && sameReconcileEntry(held, replacement, prior.SecurityDescriptors, merged):
			c.outcomes.Carried++
		case key == replaced && replaced != "" || kind == implicitDir || kind == respelledPath || kind == settledPath:
			c.outcomes.Replaced++
		case kind == absentPath:
			c.outcomes.DroppedDeleted++
		default:
			if kind == skippedExact {
				c.reconcile.keptSkipped = true
			}
			if kind == unansweredPath {
				c.keptSpelling(key)
			}
			if err := emit(held, true, nil); err != nil {
				return err
			}
			c.outcomes.Carried++
		}
		held, ok = next()
		return readErr
	}
	var failedKey string
	// A later success can clear this entire group. Only the original
	// spelling belongs in the bounded manifest sample.
	var failedPaths []string
	var failures int
	flushFailures := func() {
		s.IncompleteFiles += failures
		s.IncompleteFilePaths = append(s.IncompleteFilePaths, failedPaths...)
		failedPaths = failedPaths[:0]
		failures = 0
	}
	var cleanMatch func(string) (*SnapshotFile, error)
	var finishMatch func(*error)
	defer func() {
		if finishMatch != nil {
			finishMatch(&err)
		}
	}()
	err = c.entries.Drain(func(raw []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		f, failed, err := decodeCheckpoint(raw, c.names.entryKey)
		if err != nil {
			return err
		}
		key := string(walkKey(raw))
		if failedKey != key {
			flushFailures()
			failedKey = key
		}
		for ok && heldKey < key {
			if err := advance(); err != nil {
				return err
			}
		}
		if readErr != nil {
			return readErr
		}
		// Coverage skips tainted objects. Carry them if necessary, but
		// never let one suppress a retry, even a volatile upload.
		match := ok && heldKey == key
		if match && tainted && (failed != 0 || f.Volatile || f.Placeholder) {
			// Object order can put a tainted duplicate before a clean one.
			// Open a coverage cursor only on this rare path, keeping the
			// carry cursor intact even for arbitrarily large groups.
			if cleanMatch == nil {
				coverage := *base
				coverage.excluded = c.excluded
				cleanMatch, finishMatch = orderedMatch(ctx, coverage.Drain, c.names.entryKey)
			}
			clean, err := cleanMatch(key)
			if err != nil {
				return err
			}
			match = clean != nil
		}
		if failed != 0 {
			if !match && replaced != key {
				if len(s.IncompleteFilePaths)+len(failedPaths) < maxManifestIncompletePaths {
					failedPaths = append(failedPaths, journalEntryKey(f))
				}
				failures++
			}
			return nil
		}
		if match && (f.Volatile || f.Placeholder) {
			return nil
		}
		replaced = key
		failedPaths = failedPaths[:0]
		failures = 0
		if match && c.reconcile != nil {
			return emit(f, false, &held)
		}
		return emit(f, false, nil)
	})
	if err != nil {
		return err
	}
	flushFailures()
	for ok {
		if err := advance(); err != nil {
			return err
		}
	}
	if readErr != nil {
		return readErr
	}
	o := c.outcomes
	if base != nil && uint64(o.Carried+o.Replaced+o.DroppedByFilter+o.DroppedDeleted) != base.count {
		return errors.New("checkpoint base entry count mismatch")
	}
	c.mergeOverflow = table.overflow
	s.SecurityDescriptors = merged
	if closing {
		return c.reconcile.emit(ctx, sink)
	}
	return nil
}

func (c *seedCheckpoint) liveDirectory(name string) string {
	label, rel, _ := strings.Cut(name, "/")
	root := c.liveRoots[label]
	if root == "" || rel != "" && !seedinventory.LocalPath(filepath.FromSlash(rel)) {
		return ""
	}
	return filepath.Join(root, filepath.FromSlash(rel))
}

func (c *seedCheckpoint) autoSlice() bool {
	return c != nil && c.dispatch != nil && c.dispatch.seedAdmission != nil && c.dispatch.autoSlice
}

// A zero-byte file still needs an object. Failed uploads can also be
// pending, but only a budget deferral changes an incremental into a slice.
func (c *seedCheckpoint) deferFile(file backupFile) {
	c.budgetDeferred++
	c.pending(file)
}

func (c *seedCheckpoint) pending(file backupFile) {
	if c.reconcile != nil {
		c.reconcile.pending = true
		c.reconcile.remaining += max(0, file.size)
	}
	if c.coverage.PendingRootsTruncated {
		return
	}
	dir := path.Dir(filepath.ToSlash(file.snapshotPath))
	parts := strings.SplitN(dir, "/", 4)
	dir = c.liveDirectory(strings.Join(parts[:min(3, len(parts))], "/"))
	if dir == "" {
		return
	}
	if c.names.liveKey(dir) == c.names.liveKey(journalLookupKey(file)) { // A single-file root has no directory label of its own.
		dir = filepath.Dir(dir)
	}
	if _, seen := c.pendingSeen[dir]; seen {
		return
	}
	if len(c.coverage.PendingRoots) == coverageSampleLimit {
		c.coverage.PendingRootsTruncated = true
		return
	}
	c.pendingSeen[dir] = struct{}{}
	c.coverage.PendingRoots = append(c.coverage.PendingRoots, dir)
}

// A replay holds one receipt per live key. Reuse it only for the root
// that wrote it. Earlier journals without a label need an exact key match.
func (s *decisionSpool) seedReceiptMatches(file backupFile, line journalEntryLine) bool {
	if line.SeedRoot == "" {
		natural := s.natural(file)
		if line.BackupPath == natural {
			return true
		}
		// Ordinary uploads may also have an exact, path-derived key for
		// an overlong name or a case twin. Never match another root.
		if s.verifier == nil || !s.verifier.resumePlain {
			return false
		}
		if !objectKeyFitsStore(natural) {
			return line.BackupPath == longNameBackupPath(s.prefix, file.snapshotPath)
		}
		return line.BackupPath == caseTwinBackupPath(s.prefix, file.snapshotPath)
	}
	root, _, _ := strings.Cut(file.snapshotPath, "/")
	return root == line.SeedRoot
}

func stampSeedEntry(entry *SnapshotFile, file backupFile) {
	entry.SeedRoot, _, _ = strings.Cut(file.snapshotPath, "/")
	// On resume the receipt describes the capture, even if today's walk
	// has switched between a shadow copy and the live tree.
	entry.CapturedLive = entry.OriginalPath == ""
}
