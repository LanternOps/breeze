package seedinventory

import (
	"errors"
	"os"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// RootIdentity is a directory volume or a selected file with no queue volume.
type RootIdentity struct {
	File     bool
	volume   uint64
	recorded bool
}

// RootIdentities reads only the contiguous root prefix of the pinned queue.
// A new helper may have no inventory. Missing records provide no identity.
func RootIdentities(dir *os.Root, roots []string) (checks map[int]RootIdentity, err error) {
	checks = make(map[int]RootIdentity)
	f, err := securefs.OpenRegularInRoot(dir, "directories", false)
	if errors.Is(err, os.ErrNotExist) {
		return checks, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	s := store{Options: Options{Roots: roots}}
	s.queue.File = f
	s.QueueEnd = fi.Size()
	for pos := int64(0); pos < s.QueueEnd; {
		q, next, err := s.directory(pos)
		if err != nil {
			return nil, err
		}
		if q.rel != "" {
			break
		}
		checks[q.root] = RootIdentity{File: q.fileRoot, volume: q.id.volume, recorded: true}
		pos = next
	}
	return checks, nil
}

// Check compares only volume for directories. Recreating a directory on
// the same volume need not preserve its file ID.
func (q RootIdentity) Check(path string, info os.FileInfo) error {
	if info.IsDir() == q.File {
		return errors.New("seed root changed kind")
	}
	if q.File || !q.recorded {
		return nil
	}
	id, err := observedDirectory(nil, path, info)
	if err != nil {
		return err
	}
	if id.volume != q.volume {
		return errors.New("seed root changed volume")
	}
	return nil
}
