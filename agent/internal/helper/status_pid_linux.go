//go:build linux

package helper

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// pinProcess returns the UID pid runs as, which is what session keys are here.
// The PID is not pinned; release does nothing. The owner of /proc/<pid> is not
// used because it is root for a process that cannot be dumped.
func pinProcess(pid int) (sessionKey string, release func(), err error) {
	if pid <= 0 {
		return "", nil, errSessionUnknown
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/status")
	if err != nil {
		return "", nil, fmt.Errorf("%w: %w", errSessionUnknown, err)
	}
	for line := range strings.Lines(string(data)) {
		if rest, ok := strings.CutPrefix(line, "Uid:"); ok {
			// real, effective, saved, filesystem
			if ids := strings.Fields(rest); len(ids) == 4 {
				return ids[1], func() {}, nil
			}
		}
	}
	return "", nil, errSessionUnknown
}
