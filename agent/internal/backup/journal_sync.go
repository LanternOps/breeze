package backup

import (
	"errors"
	"log/slog"
	"os"
	"runtime"
	"sync"
	"syscall"
	"time"
)

// Each line already reaches the OS before we count it. Bound the unsynced
// tail even if the next upload stalls. Only the sync runs on the timer;
// callers still own bufio, replay state and all disk-full handling.
const (
	journalSyncInterval = 3 * time.Second
	journalSyncRecords  = 512
)

type journalSync struct {
	mu      sync.Mutex
	timer   *time.Timer
	pending int
	err     error
}

func (j *snapshotJournal) checkpoint(force bool) error {
	s := &j.syncState
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.pending++
	if force || s.pending >= journalSyncRecords {
		return j.syncLocked()
	}
	if s.timer == nil {
		var timer *time.Timer
		timer = time.AfterFunc(journalSyncInterval, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			// Stop may race a callback already waiting for the lock.
			if s.timer == timer {
				_ = j.syncLocked()
			}
		})
		s.timer = timer
	}
	return nil
}

func (j *snapshotJournal) syncLocked() error {
	s := &j.syncState
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	s.pending = 0
	s.err = j.syncFile()
	if s.err != nil {
		slog.Warn("Breeze could not save backup progress to disk. A retry may repeat work. Check the checkpoint folder and available space.", "path", j.path, "error", s.err.Error())
	}
	return s.err
}

// Join any sync in progress before closing or replacing its handle.
func (j *snapshotJournal) stopSync(keep bool) {
	s := &j.syncState
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.timer != nil {
		if keep {
			_ = j.syncLocked()
		} else {
			s.timer.Stop()
			s.timer = nil
		}
	}
	s.pending = 0
	s.err = nil
}

// Fresh journals are created directly in the verified directory. On POSIX
// persist the name as well as the contents. Windows flushes the file handle
// and does not support a separate directory sync.
func syncFreshJournal(f *os.File, root *os.Root) error {
	if err := f.Sync(); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	err = syncJournalHandle(dir)
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		logUnsupportedDirectorySync.Do(func() {
			slog.Debug("The checkpoint folder does not support syncing directory changes. Breeze will keep saving progress to the journal file.", "path", dir.Name())
		})
		err = nil
	}
	return errors.Join(err, dir.Close())
}

var logUnsupportedDirectorySync sync.Once

// Test seam for filesystem-specific sync failures.
var syncJournalHandle = (*os.File).Sync
