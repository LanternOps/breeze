package backup

import (
	"cmp"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// A zero sink is the live collector. It never opens a spool or encodes
// records. Insertion order is the walk sequence in either representation.
type walkSink struct {
	options walkOptions
	files   []backupFile
	sorted  *extsort.Sorter
	seq     uint64
}

func newWalkSink(dir *extsort.Dir, budget int) *walkSink {
	return &walkSink{options: walkOptions{dir: dir}, sorted: dir.New(budget, walkLess)}
}

func (s *walkSink) add(f backupFile) error {
	seq := s.seq
	s.seq++
	if s.sorted == nil {
		s.files = append(s.files, f)
		return nil
	}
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

func (s *walkSink) drain(visit func(backupFile) error) error {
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
