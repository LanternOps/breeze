package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// replayJournal expects the caller to hold the journal lock and supply a
// dedicated private workspace under the journal's parent. The returned spool
// owns its directory lock until Close, including when Drain is stopped early.
type journalSpool struct {
	ownedDir     *extsort.Dir
	dir          *extsort.Dir
	budget       int
	sorted       *extsort.Sorter
	header       journalHeader
	tornAt       int64
	epoch        uint64
	resumedBytes int64
	tainted      taintedOrdinals
}

func replayJournal(path, spoolDir string) (*journalSpool, error) {
	return replayWithBudget(path, spoolDir, extsort.DefaultBudget)
}

func replayWithBudget(path, spoolDir string, budget int) (_ *journalSpool, err error) {
	if _, err := LstatRegularOrMissing(path); err != nil {
		return nil, err
	}
	dir, err := extsort.Open(spoolDir)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, dir.Close())
		}
	}()
	builder := newJournalReplay(dir, budget)
	r, err := scanJournal(path, builder.add)
	if err != nil {
		return nil, err
	}
	spool, err := builder.finish(r)
	if err != nil {
		return nil, err
	}
	spool.ownedDir = dir
	return spool, nil
}

type journalReplay struct {
	dir      *extsort.Dir
	lines    *extsort.Sorter
	budget   int
	writeErr error
}

func newJournalReplay(dir *extsort.Dir, budget int) *journalReplay {
	if budget <= 0 {
		budget = extsort.DefaultBudget
	}
	budget = max(1, budget/2)
	return &journalReplay{dir: dir, lines: dir.New(budget, walkLess), budget: budget}
}

// An unaware header changes the epoch for every key without rewriting
// earlier runs. Stable sorting preserves last-line-wins within each key.
func (b *journalReplay) add(entry journalEntryLine, raw []byte, epoch uint64) error {
	key := journalEntryKey(entry.SnapshotFile)
	record := make([]byte, 0, 12+len(key)+len(raw))
	record = walkOrder.AppendUint32(record, uint32(len(key)))
	record = append(record, key...)
	record = walkOrder.AppendUint64(record, epoch)
	b.writeErr = b.lines.Add(append(record, raw...))
	return b.writeErr
}

func (b *journalReplay) finish(r *journalRead) (_ *journalSpool, err error) {
	lines := b.lines
	spool := &journalSpool{dir: b.dir, budget: b.budget, sorted: b.dir.New(b.budget, walkLess), header: r.header, tornAt: r.tornAt, epoch: r.epoch}
	// A failed collapse can leave complete runs before the first failed
	// write. Reclaim those immediately even when the workspace survives.
	defer func() {
		if err != nil {
			err = errors.Join(err, spool.Close())
		}
	}()
	paths := newPathTaint(b.dir, b.budget, nil)
	defer func() {
		if err != nil {
			err = errors.Join(err, paths.sorted.Close())
		}
	}()
	var last []byte
	emit := func() error {
		if last == nil {
			return nil
		}
		offset := 12 + len(walkKey(last))
		if offset > len(last) {
			return errInvalidWalkRecord
		}
		var entry struct {
			Size       int64  `json:"size"`
			BackupPath string `json:"backupPath"`
		}
		if err := json.Unmarshal(last[offset:], &entry); err != nil {
			return err
		}
		if err := paths.add(entry.BackupPath); err != nil {
			return err
		}
		spool.resumedBytes += entry.Size
		return spool.sorted.Add(last)
	}
	err = lines.Drain(func(b []byte) error {
		if last != nil && string(walkKey(last)) != string(walkKey(b)) {
			if err := emit(); err != nil {
				return err
			}
		}
		last = b
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := emit(); err != nil {
		return nil, err
	}
	if err := lines.Close(); err != nil {
		return nil, err
	}
	spool.tainted, err = paths.finish()
	if err != nil {
		return nil, err
	}
	return spool, nil
}

// Only replayWithBudget creates a dedicated directory. Append-only
// replay borrows its run workspace alongside the walk and base sorts.
func (s *journalSpool) Close() error {
	err := s.sorted.Close()
	if s.ownedDir != nil {
		err = errors.Join(err, s.ownedDir.Close())
	}
	return err
}

func (s *journalSpool) Drain(visit func(journalEntryLine) error) error {
	var ordinal uint64
	return s.sorted.Drain(func(b []byte) error {
		start := 4 + len(walkKey(b)) + 8
		if start > len(b) {
			return errInvalidWalkRecord
		}
		var e journalEntryLine
		if err := json.Unmarshal(b[start:], &e); err != nil {
			return err
		}
		if walkOrder.Uint64(b[start-8:]) != s.epoch {
			e.Verification = nil
		} else if s.tornAt != noTornTail {
			// Never reuse evidence across a tear. An unsuccessful repair
			// still needs to know which lines have evidence on disk.
			e.maskedVerification = e.Verification != nil
			e.Verification = nil
		}
		e.tainted = s.tainted.has(ordinal)
		// The spool always describes sequence zero. Re-draining it after
		// a replacement must not promote the old metadata to that write.
		ordinal++
		return visit(e)
	})
}

// A completed manifest can be revisited for retractions without keeping
// the file list. Restrict the decoder to the exact array used by H0.
func (index manifestIndex) eachFile(visit func(int, SnapshotFile) error) error {
	if index.keys != nil {
		count := 0
		err := index.keys.Drain(func(b []byte) error {
			f, seq, err := decodeWalkRecord(b)
			if err != nil {
				return err
			}
			if seq != uint64(count) {
				return errors.New("manifest key order mismatch")
			}
			count++
			return visit(count-1, SnapshotFile{SourcePath: f.sourcePath, BackupPath: f.snapshotPath, Kind: f.kind})
		})
		if err == nil && count != index.Len() {
			return errors.New("manifest key count mismatch")
		}
		return err
	}
	dec := json.NewDecoder(io.NewSectionReader(index.reader, index.offset, index.length))
	start, err := dec.Token()
	if err != nil {
		return err
	}
	if start != json.Delim('[') {
		return errors.New("missing manifest file array")
	}
	i := 0
	for dec.More() {
		var f SnapshotFile
		if err := dec.Decode(&f); err != nil {
			return err
		}
		if i >= index.Len() {
			return errors.New("excess manifest files")
		}
		if err := visit(i, f); err != nil {
			return err
		}
		i++
	}
	end, err := dec.Token()
	if err != nil {
		return err
	}
	if end != json.Delim(']') || i != index.Len() || dec.InputOffset() != index.length {
		return errors.New("manifest file index mismatch")
	}
	return nil
}

func (v *resumeVerifier) confirmManifestIndex(provider providers.BackupProvider, id string, index manifestIndex) error {
	if v == nil || !v.reliedOnCachedStored {
		return nil
	}
	items, err := listSnapshotPrefixItems(provider, id)
	if err != nil {
		return fmt.Errorf("could not confirm the objects of snapshot %s are stored, nothing was published: %w", id, err)
	}
	return v.confirmReplayFiles(items, id, index.Len(), index.eachFile)
}

type manifestFileScan func(visit func(int, SnapshotFile) error) error

func (v *resumeVerifier) confirmReplayObjects(items []string, snapshot *Snapshot) error {
	return v.confirmReplayFiles(items, snapshot.ID, len(snapshot.Files), func(visit func(int, SnapshotFile) error) error {
		for i, f := range snapshot.Files {
			if err := visit(i, f); err != nil {
				return err
			}
		}
		return nil
	})
}

// Stable sorting puts the listing before every manifest occurrence of
// the same exact key. Keep only one bit per ordinal so diagnostics and
// retractions can follow manifest order, including duplicate paths.
func (v *resumeVerifier) confirmReplayFiles(items []string, id string, total int, scan manifestFileScan) (err error) {
	s := v.journal.replay
	if s == nil {
		return errors.New("missing journal replay for stored object confirmation")
	}
	paths := s.dir.New(s.budget, walkLess)
	defer func() { err = errors.Join(err, paths.Close()) }()
	for _, item := range items {
		if err := paths.Add(spoolKey(item)); err != nil {
			return err
		}
	}
	if err := scan(func(i int, f SnapshotFile) error {
		if !f.HasContent() || isReferenceEntry(f, id) {
			return nil
		}
		return paths.Add(walkOrder.AppendUint64(spoolKey(f.BackupPath), uint64(i)))
	}); err != nil {
		return err
	}
	missing := make(taintedOrdinals, (total+63)/64)
	count, first := 0, total
	var firstPath string
	var listed string
	haveListed := false
	if err := paths.Drain(func(b []byte) error {
		key := walkKey(b)
		tail := b[4+len(key):]
		if len(tail) == 0 {
			listed = string(key)
			haveListed = true
			return nil
		}
		if !haveListed || string(key) != listed {
			i := walkOrder.Uint64(tail)
			missing.mark(i)
			if int(i) < first {
				first, firstPath = int(i), string(key)
			}
			count++
		}
		return nil
	}); err != nil {
		return err
	}
	if count == 0 {
		return nil
	}
	if err := v.recordMissingReplay(scan, missing); err != nil {
		return err
	}
	return fmt.Errorf("%d objects of snapshot %s are missing from storage (first: %s), nothing was published; the next run uploads them again", count, id, firstPath)
}

func spoolKey(key string) []byte {
	return append(walkOrder.AppendUint32(nil, uint32(len(key))), key...)
}

// The open-time replay predates this run's uploads. Only on a failed
// listing comparison, read the completed lines once for ALL missing keys.
// Stable sorting groups each key's history before its ordinal requests.
// A second sort restores manifest order before appending missing verdicts.
func (v *resumeVerifier) recordMissingReplay(scan manifestFileScan, missing taintedOrdinals) (err error) {
	s := v.journal.replay
	history := s.dir.New(s.budget, walkLess)
	ordered := s.dir.New(s.budget, func(a, b []byte) bool { return walkOrder.Uint64(a) < walkOrder.Uint64(b) })
	defer func() {
		v.journal.current = nil
		err = errors.Join(err, history.Close(), ordered.Close())
	}()
	_, err = scanJournal(v.journal.path, func(line journalEntryLine, raw []byte, _ uint64) error {
		b := append(spoolKey(journalEntryKey(line.SnapshotFile)), 0)
		return history.Add(append(b, raw...))
	})
	if err != nil {
		return err
	}
	if err := scan(func(i int, f SnapshotFile) error {
		if !missing.has(uint64(i)) {
			return nil
		}
		b := append(spoolKey(journalEntryKey(f)), 1)
		return history.Add(walkOrder.AppendUint64(b, uint64(i)))
	}); err != nil {
		return err
	}
	var lastKey string
	var last []byte
	if err := history.Drain(func(b []byte) error {
		key := walkKey(b)
		tail := b[4+len(key):]
		if tail[0] == 0 {
			lastKey, last = string(key), tail[1:]
			return nil
		}
		if last != nil && lastKey == string(key) {
			return ordered.Add(append(tail[1:], last...))
		}
		return nil
	}); err != nil {
		return err
	}
	now := time.Now().UTC()
	return ordered.Drain(func(b []byte) error {
		var line journalEntryLine
		if err := json.Unmarshal(b[8:], &line); err != nil {
			return err
		}
		v.journal.current = &line
		_ = v.journal.recordVerification(line.SnapshotFile, journalVerification{StoredObjectCheck: storedCheckMissing, VerifiedAt: now, BaseGeneration: v.generation})
		return nil
	})
}
