//go:build !windows

package backup

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// lockOpenNoFollow makes the lock file's open fail on a symlink.
const lockOpenNoFollow = unix.O_NOFOLLOW

// isLockContention reports whether a failed lockJournalFile means another
// holder has the lock (flock's LOCK_NB answer), as opposed to a real error.
func isLockContention(err error) bool {
	return errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN)
}

// fileLockKey is the process-local identity of a lock path. Paths on the
// supported Unix file systems are case-sensitive.
func fileLockKey(cleanPath string) string { return cleanPath }

// isReparsePoint is false off Windows: a symlink is caught by its mode bits.
func isReparsePoint(os.FileInfo) bool { return false }
