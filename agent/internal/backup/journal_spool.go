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
	dir    *extsort.Dir
	sorted *extsort.Sorter
	header journalHeader
	tornAt int64
	epoch  uint64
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
	lines := dir.New(budget, walkLess)
	// An unaware header changes the epoch for every key without rewriting
	// earlier runs. Stable sorting preserves last-line-wins within each key.
	r, err := scanJournal(path, func(entry journalEntryLine, raw []byte, epoch uint64) error {
		key := journalEntryKey(entry.SnapshotFile)
		b := walkOrder.AppendUint32(nil, uint32(len(key)))
		b = append(b, key...)
		b = walkOrder.AppendUint64(b, epoch)
		return lines.Add(append(b, raw...))
	})
	if err != nil {
		return nil, err
	}
	spool := &journalSpool{dir: dir, sorted: dir.New(budget, walkLess), header: r.header, tornAt: r.tornAt, epoch: r.epoch}
	var last []byte
	emit := func() error {
		if last == nil {
			return nil
		}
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

func (s *journalSpool) Close() error { return s.dir.Close() }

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
