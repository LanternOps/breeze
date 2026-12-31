package helper

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// errFolderBusy is returned when an operation in a session folder is held up
// by another process for longer than folderOpWait, and at once while such an
// operation is still under way.
var errFolderBusy = errors.New("session folder is busy")

// folderOpWait bounds one runInFolder call. A var so tests can shorten it.
var folderOpWait = 3 * time.Second

var (
	folderOpsMu sync.Mutex
	folderOps   = make(map[string]bool) // folders with an operation under way
)

// runInFolder runs op, which touches files the session's user can also open,
// without letting that user hold up the caller: the heartbeat does this work
// with Manager.mu held, and Windows lets whoever has a file open delay the next
// open, rename or delete of it.
//
// An op that takes too long is left to finish on its own and the caller gets
// errFolderBusy. Until it has finished, every other call for the same folder
// fails with errFolderBusy without waiting. So a held file costs one wait and
// one goroutine, and a late op never runs beside, or after, a newer one.
func runInFolder(dir string, op func() error) error {
	key := filepath.Clean(dir)
	folderOpsMu.Lock()
	if folderOps[key] {
		folderOpsMu.Unlock()
		return fmt.Errorf("%s: %w", dir, errFolderBusy)
	}
	folderOps[key] = true
	folderOpsMu.Unlock()

	done := make(chan error, 1)
	late := make(chan struct{})
	go func() {
		err := op()
		folderOpsMu.Lock()
		delete(folderOps, key)
		folderOpsMu.Unlock()
		done <- err
		select {
		case <-late:
			if err != nil {
				log.Warn("a delayed session folder operation failed", "path", dir, "error", err.Error())
			}
		default:
		}
	}()
	timer := time.NewTimer(folderOpWait)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-timer.C:
		close(late)
		return fmt.Errorf("%s: %w", dir, errFolderBusy)
	}
}

// removeSessionFolders removes the sessions folder, one session at a time so
// that a busy one neither holds up nor hides the others. What stays is retried
// on the next heartbeat.
func removeSessionFolders(sessionsDir string) error {
	entries, err := os.ReadDir(sessionsDir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	var errs []error
	for _, e := range entries {
		path := filepath.Join(sessionsDir, e.Name())
		if err := runInFolder(path, func() error { return os.RemoveAll(path) }); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	return os.RemoveAll(sessionsDir)
}
