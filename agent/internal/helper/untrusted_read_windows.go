//go:build windows

package helper

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// errFileBusy is returned for a file whose holder must first release an oplock.
// An ordinary open would wait for that, for as long as the holder likes.
var errFileBusy = errors.New("held by another process")

// A scanner or indexer holding an oplock releases it within milliseconds of
// being asked, so a busy file is tried again for a moment.
const (
	busyRetries = 5
	busyWait    = 50 * time.Millisecond
)

// heldByAnotherProcess reports whether err came from a file or folder someone
// else has open.
func heldByAnotherProcess(err error) bool {
	return errors.Is(err, errFolderBusy) || errors.Is(err, errFileBusy) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}

// openUntrustedFile opens path read-only. The session's user can add files to
// the folder (#14048), so a link is opened as itself, never followed, and
// readUntrustedFile then rejects it by type; and the open never waits for an
// oplock holder.
func openUntrustedFile(path string) (*os.File, error) {
	h, err := openWithoutWaiting(path, windows.GENERIC_READ)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}

// configReplaceable reports errFileBusy when renaming over path would wait for
// a process holding an oplock on it. It is a check beforehand, which spares the
// common case a blocked rename; runInFolder bounds one that is held right after
// it. Every other condition is the rename's to judge.
func configReplaceable(path string) error {
	h, err := openWithoutWaiting(path, windows.DELETE|windows.FILE_READ_ATTRIBUTES)
	if errors.Is(err, errFileBusy) {
		return err
	}
	if err == nil {
		_ = windows.CloseHandle(h)
	}
	return nil
}

// openWithoutWaiting opens an existing file, retrying a busy one for at most
// busyRetries*busyWait.
func openWithoutWaiting(path string, access uint32) (windows.Handle, error) {
	for try := 0; ; try++ {
		h, err := tryOpen(path, access)
		if !errors.Is(err, errFileBusy) || try == busyRetries {
			return h, err
		}
		time.Sleep(busyWait)
	}
}

// tryOpen opens an existing file through the native call, because only that has
// FILE_COMPLETE_IF_OPLOCKED. It opens the file by its whole path: opening the
// folder first could itself wait for whoever has the folder open.
func tryOpen(path string, access uint32) (windows.Handle, error) {
	fail := func(err error) (windows.Handle, error) {
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: path, Err: err}
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return fail(err)
	}
	name, err := windows.NewNTUnicodeString(ntPath(abs))
	if err != nil {
		return fail(err)
	}
	attrs := windows.OBJECT_ATTRIBUTES{ObjectName: name, Attributes: windows.OBJ_CASE_INSENSITIVE}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var (
		h    windows.Handle
		iosb windows.IO_STATUS_BLOCK
	)
	err = windows.NtCreateFile(&h, access|windows.SYNCHRONIZE, &attrs, &iosb, nil, 0, shareAll, windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_COMPLETE_IF_OPLOCKED, 0, 0)
	if errors.Is(err, windows.STATUS_OPLOCK_BREAK_IN_PROGRESS) {
		// A success status that still returns a handle, whose reads would wait.
		_ = windows.CloseHandle(h)
		return fail(errFileBusy)
	}
	var status windows.NTStatus
	if errors.As(err, &status) {
		return fail(status.Errno())
	}
	if err != nil {
		return fail(err)
	}
	return h, nil
}

// ntPath is an absolute Win32 path in the form the native calls take.
func ntPath(abs string) string {
	if rest, ok := strings.CutPrefix(abs, `\\?\`); ok {
		return `\??\` + rest
	}
	if rest, ok := strings.CutPrefix(abs, `\\`); ok {
		return `\??\UNC\` + rest
	}
	return `\??\` + abs
}
