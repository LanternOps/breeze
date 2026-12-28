//go:build windows

package extsort

import (
	"errors"
	"fmt"
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestIsFullWindowsCodes(t *testing.T) {
	for _, code := range []windows.Errno{windows.ERROR_DISK_FULL, windows.ERROR_HANDLE_DISK_FULL, windows.ERROR_DISK_QUOTA_EXCEEDED} {
		wrapped := fmt.Errorf("write spool: %w", &os.PathError{Op: "write", Path: "spool", Err: code})
		if !IsFull(wrapped) {
			t.Errorf("IsFull(%d) = false, want true", uintptr(code))
		}
		if got := WriteError(t.TempDir(), 1, wrapped); !errors.Is(got, ErrDiskFull) {
			t.Errorf("WriteError(%d) = %v, want ErrDiskFull", uintptr(code), got)
		}
	}
	if IsFull(windows.ERROR_ACCESS_DENIED) {
		t.Error("IsFull(ERROR_ACCESS_DENIED) = true, want false")
	}
}
