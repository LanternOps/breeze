package backup

import (
	"errors"
	"math"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// projectFileSpool estimates peak disk use from the last available counts.
// The design budgets 260 bytes each for walk and decisions, 600 for manifest,
// 300 per base entry and another copy of the journal. Saturate on overflow
// so a corrupt estimate cannot disable preflight.
func projectFileSpool(previous, base, journalBytes uint64) uint64 {
	const perFile = 260 + 260 + 600
	if base > (math.MaxUint64-journalBytes)/300 {
		return math.MaxUint64
	}
	needed := journalBytes + base*300
	files := max(previous, base)
	if files > (math.MaxUint64-needed)/perFile {
		return math.MaxUint64
	}
	return needed + files*perFile
}

type fileSpool struct {
	*extsort.Dir
	path    string
	release func()
	free    extsort.FreeSpace
}

// openWalkSpool is only for spill-enabled walks. The caller projects the
// working set before scanning and must close the workspace on every exit.
func openWalkSpool(staging string, projected uint64) (*fileSpool, error) {
	return openFileSpool(staging, projected, nil)
}

// The journal subtree is already excluded by both its live and VSS paths.
// A configured staging directory may be shared, so require privacy only
// on the helper-owned leaf and its run directory. The lock outlives the
// run directory to prevent contenders locking different inodes.
func openFileSpool(staging string, projected uint64, free extsort.FreeSpace) (_ *fileSpool, err error) {
	journal, ok := resolveJournalDir(staging)
	if !ok || !filepath.IsAbs(journal) {
		return nil, errors.New("no trusted backup journal location")
	}
	root := filepath.Join(journal, ".breeze-file-spool")
	if err := privateSpoolDir(root); err != nil {
		return nil, extsort.WriteError(root, projected, err)
	}
	release, err := AcquireFileLock(filepath.Join(root, "run.lock"))
	if err != nil {
		return nil, extsort.WriteError(root, projected, err)
	}

	s := &fileSpool{release: release, free: free}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	path := filepath.Join(root, "run")
	if _, err := os.Lstat(path); err == nil {
		if err := securefs.CheckPrivateDir(path); err != nil {
			return nil, err
		}
		if err := os.RemoveAll(path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := privateSpoolDir(path); err != nil {
		return nil, extsort.WriteError(path, projected, err)
	}
	// Close only removes a run directory after we have verified ownership.
	s.path = path
	if err := s.checkSpace(projected); err != nil {
		return nil, err
	}
	s.Dir, err = extsort.OpenWithFreeSpace(path, free)
	if err != nil {
		return nil, err
	}
	return s, nil
}

// Never repair permissions on a pre-existing leaf.
func privateSpoolDir(path string) error {
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		if err := securefs.EnsurePrivateDir(path); err != nil {
			return err
		}
	}
	return securefs.CheckPrivateDir(path)
}

func (s *fileSpool) checkSpace(need uint64) error { return extsort.CheckSpace(s.path, need, s.free) }

func (s *fileSpool) Close() error {
	if s.release == nil {
		return nil
	}
	defer s.release()
	s.release = nil
	if s.path == "" {
		return nil
	}
	var err error
	if s.Dir != nil {
		err = s.Dir.Close()
	}
	return errors.Join(err, os.RemoveAll(s.path))
}
