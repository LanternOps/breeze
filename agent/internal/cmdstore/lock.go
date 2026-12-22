package cmdstore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const lockName = dirName + ".lock"

// takeLock makes this process the only user of the store under root, until
// unlock or its death. Two processes would each delete the log the other still
// appends to. The lock file lies beside the store directory, which moveAside
// renames, and is never deleted: otherwise one process could lock a new file
// while another holds the old one.
func (s *Store) takeLock(root string) error {
	path := filepath.Join(root, lockName)
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", path)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if err = lockFile(f); err == nil {
		err = secureFile(path)
	}
	if err == nil {
		s.lock = f
		return nil
	}
	_ = f.Close()
	if isLocked(err) {
		return ErrInUse
	}
	return fmt.Errorf("lock %s: %w", path, err)
}

// release closes the log and, after it, lets another process open the store.
func (s *Store) release() error {
	var err error
	if s.log != nil {
		err = s.log.f.Close()
	}
	if s.lock != nil {
		err = errors.Join(err, unlockFile(s.lock), s.lock.Close())
	}
	return err
}

// InUse reports whether another process has, or may have, the store under root
// open: a lock that cannot be tried counts as held. It does not touch the store.
func InUse(root string) bool {
	var s Store
	if err := s.takeLock(root); err != nil {
		return true
	}
	_ = s.release()
	return false
}
