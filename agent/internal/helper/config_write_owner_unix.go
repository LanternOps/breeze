//go:build !windows

package helper

import (
	"os"
	"syscall"
)

// dirOwnerUID returns the uid that owns dir, or -1 when it cannot be read.
func dirOwnerUID(dir string) int {
	fi, err := os.Stat(dir)
	if err != nil {
		return -1
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return -1
	}
	return int(st.Uid)
}
