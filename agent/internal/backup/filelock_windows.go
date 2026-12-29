//go:build windows

package backup

import (
	"errors"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// lockOpenNoFollow is 0 on Windows: os.OpenFile has no no-follow flag there;
// the Lstat before the open and the handle check after it refuse a link.
const lockOpenNoFollow = 0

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

// isReparsePoint reports whether fi (from os.Lstat) carries
// FILE_ATTRIBUTE_REPARSE_POINT: a junction, a symlink or any other reparse
// point, whatever mode bits Go reports for it.
func isReparsePoint(fi os.FileInfo) bool {
	data, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return ok && data != nil && data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
