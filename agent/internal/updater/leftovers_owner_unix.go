//go:build !windows

package updater

import (
	"os"
	"syscall"
)

// ownFile reports whether the user the agent runs as owns the file.
func ownFile(_ string, info os.FileInfo) bool {
	return ownedByUID(info, os.Geteuid())
}

func ownedByUID(info os.FileInfo, uid int) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int64(stat.Uid) == int64(uid)
}
