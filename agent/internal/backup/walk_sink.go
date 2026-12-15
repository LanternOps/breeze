package backup

import (
	"cmp"
	"errors"
	"path/filepath"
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

// openWalkSpool is only for spill-enabled walks. The caller projects the
// working set before scanning and must close the workspace on every exit.
func openWalkSpool(staging string, projected uint64) (*extsort.Dir, error) {
	journal, ok := resolveJournalDir(staging)
	if !ok || !filepath.IsAbs(journal) {
		return nil, errors.New("no trusted backup journal location")
	}
	parent := filepath.Dir(journal)
	if _, err := TrustedStateDir(parent); err != nil {
		return nil, err
	}
	path := filepath.Join(parent, "backup-walk-spool")
	if _, err := TrustedStateDir(path); err != nil {
		return nil, err
	}
	d, err := extsort.Open(path)
	if err != nil {
		return nil, err
	}
	if err := extsort.CheckSpace(path, projected, nil); err != nil {
		return nil, errors.Join(err, d.Close())
	}
	return d, nil
}
