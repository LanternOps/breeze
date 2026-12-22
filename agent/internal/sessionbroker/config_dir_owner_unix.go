//go:build !windows

package sessionbroker

import (
	"os"
	"syscall"
)

// dirOwnedByCurrentUser reports whether the directory's owner is this
// process's effective user.
func dirOwnedByCurrentUser(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid()
}
