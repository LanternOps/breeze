package backup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// ErrLockBusy reports that another run, in this process or another one,
// holds the lock.
var ErrLockBusy = errors.New("lock is held by another run")

var (
	heldFileLocksMu sync.Mutex
	heldFileLocks   = map[string]bool{}
)

// AcquireFileLock takes an exclusive, non-blocking lock on the file at path,
// creating its parent directory (0700) and the file (0600) when missing. A
// non-regular file at path (a symlink, an empty directory) is removed and
// replaced first, as acquireJournalLock does.
//
// The lock is both a process-local claim (a second caller in this process
// gets ErrLockBusy) and an operating-system lock (LockFileEx on Windows,
// flock elsewhere; lockJournalFile), so another process gets ErrLockBusy too.
// The OS drops the lock when its holder exits, however it exits: a crashed
// run never keeps it. release unlocks and closes the file; it is idempotent
// and never removes the file (removing it would let two holders lock two
// different files at one path).
func AcquireFileLock(path string) (release func(), err error) {
	if path == "" {
		return nil, errors.New("lock path is required")
	}
	key := fileLockKey(filepath.Clean(path))
	heldFileLocksMu.Lock()
	if heldFileLocks[key] {
		heldFileLocksMu.Unlock()
		return nil, ErrLockBusy
	}
	heldFileLocks[key] = true
	heldFileLocksMu.Unlock()
	unclaim := func() {
		heldFileLocksMu.Lock()
		delete(heldFileLocks, key)
		heldFileLocksMu.Unlock()
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		unclaim()
		return nil, fmt.Errorf("create the directory of lock %s: %w", path, err)
	}
	if fi, err := os.Lstat(path); err == nil && !fi.Mode().IsRegular() {
		if rmErr := os.Remove(path); rmErr != nil {
			unclaim()
			return nil, fmt.Errorf("remove non-regular lock file %s: %w", path, rmErr)
		}
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		unclaim()
		return nil, fmt.Errorf("open lock %s: %w", path, err)
	}
	if err := lockJournalFile(f); err != nil {
		_ = f.Close()
		unclaim()
		if isLockContention(err) {
			return nil, ErrLockBusy
		}
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = unlockJournalFile(f)
			_ = f.Close()
			unclaim()
		})
	}, nil
}
