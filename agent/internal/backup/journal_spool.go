package backup

import (
	"encoding/json"
	"errors"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// replayJournal expects the caller to hold the journal lock and supply a
// dedicated private workspace under the journal's parent. The returned spool
// owns its directory lock until Close, including when Drain is stopped early.
type journalSpool struct {
	ownedDir     *extsort.Dir
	sorted       *extsort.Sorter
	header       journalHeader
	tornAt       int64
	epoch        uint64
	resumedBytes int64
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
	spool := &journalSpool{sorted: b.dir.New(b.budget, walkLess), header: r.header, tornAt: r.tornAt, epoch: r.epoch}
	// A failed collapse can leave complete runs before the first failed
	// write. Reclaim those immediately even when the workspace survives.
	defer func() {
		if err != nil {
			err = errors.Join(err, spool.Close())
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
			Size int64 `json:"size"`
		}
		if err := json.Unmarshal(last[offset:], &entry); err != nil {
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
	return s.sorted.Drain(func(b []byte) error {
		start := 4 + len(walkKey(b)) + 8
		if start > len(b) {
			return errInvalidWalkRecord
		}
		var e journalEntryLine
		if err := json.Unmarshal(b[start:], &e); err != nil {
			return err
		}
		if s.tornAt != noTornTail || walkOrder.Uint64(b[start-8:]) != s.epoch {
			e.Verification = nil
		}
		return visit(e)
	})
}
