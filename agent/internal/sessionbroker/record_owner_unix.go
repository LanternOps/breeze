//go:build !windows

package sessionbroker

import (
	"os"
	"syscall"
)

// fileOwnedByCurrentUser reports whether info's owner is this process's
// effective user and the file has a single link, so it is not another file
// reached through a hard link someone else created.
func fileOwnedByCurrentUser(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid() && st.Nlink == 1
}
