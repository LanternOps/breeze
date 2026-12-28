package backup

import (
	"cmp"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// A zero sink is the live collector. It never opens a spool or encodes
// records. Insertion order is the walk sequence in either representation.
type walkSink struct {
	scanned     func()
	permissions *sdTable
	options     walkOptions
	files       []backupFile
	sorted      *extsort.Sorter
	seq         uint64
}

func newWalkSink(dir *extsort.Dir, budget int) *walkSink {
	return &walkSink{permissions: newFileSDTable(), options: walkOptions{dir: dir}, sorted: dir.New(budget, walkLess)}
}

func (s *walkSink) add(f backupFile) error {
	seq := s.seq
	s.seq++
	if s.scanned != nil {
		s.scanned()
	}
	if s.sorted == nil {
		s.files = append(s.files, f)
		return nil
	}
	f.walkSlot = s.permissions.index(f.sd)
	f.sd = nil
	b, err := encodeWalkRecord(f, seq)
	if err != nil {
		return err
	}
	return s.sorted.Add(b)
}

func (s *walkSink) sortedFiles() []backupFile {
	slices.SortStableFunc(s.files, func(a, b backupFile) int { return cmp.Compare(a.snapshotPath, b.snapshotPath) })
	s.files = slices.CompactFunc(s.files, func(a, b backupFile) bool { return duplicatePath(a.snapshotPath, b.snapshotPath) })
	return s.files
}

func duplicatePath(a, b string) bool {
	if a != b {
		return false
	}
	log.Debug("duplicate backup path skipped", "snapshotPath", a)
	return true
}

func (s *walkSink) resolve(f *backupFile) error {
	switch {
	case f.walkSlot == 0:
		return nil
	case f.walkSlot == sdOverflow:
		f.sd = []byte(overflowRecord)
	case f.walkSlot < 0 || s.permissions == nil || f.walkSlot > len(s.permissions.blobs):
		return errInvalidWalkRecord
	default:
		f.sd = s.permissions.blobs[f.walkSlot-1]
	}
	f.walkSlot = 0
	return nil
}

func (s *walkSink) drain(visit func(backupFile) error) error {
	return s.drainSlots(func(f backupFile) error {
		if err := s.resolve(&f); err != nil {
			return err
		}
		return visit(f)
	})
}

func (s *walkSink) drainSlots(visit func(backupFile) error) error {
	if s.sorted == nil {
		for _, f := range s.sortedFiles() {
			if err := visit(f); err != nil {
				return err
			}
		}
		return nil
	}
	var prev string
	first := true
	return s.sorted.Drain(func(b []byte) error {
		f, _, err := decodeWalkRecord(b)
		if err != nil {
			return err
		}
		if !first && duplicatePath(prev, f.snapshotPath) {
			return nil
		}
		first = false
		prev = f.snapshotPath
		return visit(f)
	})
}

// finish releases the last partial batch once the walk has spilled. A small
// walk stays in memory, even after the last record.
func (s *walkSink) finish() error {
	if s.sorted != nil && s.sorted.Spilled() {
		return s.sorted.Flush()
	}
	return nil
}
