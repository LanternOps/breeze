//go:build darwin

package helper

import (
	"fmt"
	"math"
	"strconv"

	"golang.org/x/sys/unix"
)

// pinProcess returns the UID pid runs as, which is what session keys are here.
// macOS has nothing to pin a PID with; release does nothing.
func pinProcess(pid int) (sessionKey string, release func(), err error) {
	if pid <= 0 || pid > math.MaxInt32 {
		return "", nil, errSessionUnknown
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return "", nil, fmt.Errorf("%w: %w", errSessionUnknown, err)
	}
	return strconv.FormatUint(uint64(info.Eproc.Ucred.Uid), 10), func() {}, nil
}
