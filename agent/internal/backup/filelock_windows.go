//go:build windows

package backup

import (
	"errors"
	"strings"

	"golang.org/x/sys/windows"
)

// isLockContention reports whether a failed lockJournalFile means another
// holder has the lock (LockFileEx with LOCKFILE_FAIL_IMMEDIATELY answers
// ERROR_LOCK_VIOLATION; ERROR_IO_PENDING on an overlapped handle), as opposed
// to a real error.
func isLockContention(err error) bool {
	return errors.Is(err, windows.ERROR_LOCK_VIOLATION) || errors.Is(err, windows.ERROR_IO_PENDING)
}

// fileLockKey is the process-local identity of a lock path: NTFS paths
// compare case-insensitively.
func fileLockKey(cleanPath string) string { return strings.ToLower(cleanPath) }
