package backup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// ErrLockBusy reports that another run, in this process or another one,
// holds the lock.
var ErrLockBusy = extsort.ErrLockBusy

var (
	heldFileLocksMu sync.Mutex
	heldFileLocks   = map[string]bool{}
)

// AcquireFileLock takes an exclusive, non-blocking lock on the file at path,
// creating its parent directory (0700) and the file (0600) when missing. A
// non-regular file at path (a symlink, a reparse point, a directory) is
// refused with an error wrapping ErrUntrustedStateDir and left in place:
// never removed, replaced or followed (the only callers are SYSTEM helpers
// keeping their locks in a private state folder, where such a file means
// someone else wrote there).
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
	return acquireFileLock(path, func() (*os.File, error) {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, fmt.Errorf("create the directory of lock %s: %w", path, err)
		}
		if _, err := LstatRegularOrMissing(path); err != nil {
			return nil, fmt.Errorf("lock %s: %w", path, err)
		}
		f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|lockOpenNoFollow, 0o600)
		if err != nil {
			return nil, fmt.Errorf("open lock %s: %w", path, err)
		}
		return f, nil
	})
}

// acquireFileLockInRoot is AcquireFileLock for the file name directly inside
// root, which the caller has already verified. The file is inspected and
// opened relative to root's handle, so a rename or symlink at root's old
// pathname cannot redirect it. path names the lock in errors and is the
// process-local claim; nothing opens it by path.
func acquireFileLockInRoot(root *os.Root, name, path string) (release func(), err error) {
	if root == nil || name == "" || path == "" {
		return nil, errors.New("lock root, name and path are required")
	}
	return acquireFileLock(path, func() (*os.File, error) {
		fi, err := root.Lstat(name)
		if _, err := regularOrMissing(path, fi, err); err != nil {
			return nil, fmt.Errorf("lock %s: %w", path, err)
		}
		f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return nil, fmt.Errorf("open lock %s: %w", path, err)
		}
		return f, nil
	})
}

func acquireFileLock(path string, open func() (*os.File, error)) (release func(), err error) {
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

	f, err := open()
	if err != nil {
		unclaim()
		return nil, err
	}
	// The path is checked again through the open handle: what was opened is
	// a regular file, whatever happened between the check and the open.
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		_ = f.Close()
		unclaim()
		if err == nil {
			err = &StateDirError{Path: path, Reason: "it is not a regular file (left as is)"}
		}
		return nil, fmt.Errorf("lock %s: %w", path, err)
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
