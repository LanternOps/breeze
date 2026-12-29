//go:build windows

package helper

import (
	"fmt"
	"math"
	"strconv"

	"golang.org/x/sys/windows"
)

// pinProcess returns the Windows session pid runs in, the form session keys
// have. Windows does not reuse a PID while a handle to its process is open, so
// the PID means the same process until release is called.
func pinProcess(pid int) (sessionKey string, release func(), err error) {
	if pid <= 0 || int64(pid) > math.MaxUint32 {
		return "", nil, errSessionUnknown
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", nil, fmt.Errorf("%w: %w", errSessionUnknown, err)
	}
	var session uint32
	if err := windows.ProcessIdToSessionId(uint32(pid), &session); err != nil {
		_ = windows.CloseHandle(h)
		return "", nil, fmt.Errorf("%w: %w", errSessionUnknown, err)
	}
	return strconv.FormatUint(uint64(session), 10), func() { _ = windows.CloseHandle(h) }, nil
}
