package cmdstore

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
)

const reserveName = "reserve"

func readRandom(b []byte) error {
	_, err := rand.Read(b)
	return err
}

func (s *Store) reservePath() string { return filepath.Join(s.dir, reserveName) }

// releaseReserve frees the space held back for a full disk. It reports whether
// a retry is worth it: false once the reserve is gone or cannot be removed.
func (s *Store) releaseReserve() bool {
	s.reserveRetryAt = s.upNow() + s.limits.reserveRetry.Milliseconds()
	if err := fault("reserve.remove", s.reservePath()); err != nil {
		return false
	}
	if err := os.Remove(s.reservePath()); err != nil {
		return false
	}
	_ = syncDir(s.dir) // only frees the space sooner
	log.Warn("disk refused a write; released the reserved space", "dir", s.dir)
	return true
}

// restoreReserve writes the reserve again if it is missing or short. Failure is
// normal while the disk is full, so it is tried at most once per interval.
func (s *Store) restoreReserve() {
	if s.upNow() < s.reserveRetryAt {
		return
	}
	info, err := os.Lstat(s.reservePath())
	if err == nil && info.Mode().IsRegular() && info.Size() == s.limits.reserveBytes {
		s.reserveRetryAt = s.upNow() + s.limits.reserveRetry.Milliseconds()
		return
	}
	s.reserveRetryAt = s.upNow() + s.limits.reserveRetry.Milliseconds()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return
	}
	// Random bytes, so that a compressing filesystem really sets them aside.
	content := make([]byte, s.limits.reserveBytes)
	if err := readRandom(content); err != nil {
		return
	}
	if _, err := replaceFile(s.reservePath(), content); err != nil {
		log.Debug("cannot set aside the command store's reserved space yet", "dir", s.dir, "error", err.Error())
	}
}
