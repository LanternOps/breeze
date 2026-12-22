//go:build !windows

package helper

import (
	"os"
	"path/filepath"
	"syscall"
)

// The installed daemon uses a machine config directory beneath a system path.
// Check the directory before the entry so users cannot replace the checked file.
func trustedAssistReceipt(path string) bool {
	for _, name := range []string{filepath.Dir(path), path} {
		info, err := os.Lstat(name)
		if err != nil || info.Mode().Perm()&0022 != 0 {
			return false
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 {
			return false
		}
		if name == path {
			return info.Mode().IsRegular() && st.Nlink == 1
		}
		if !info.IsDir() {
			return false
		}
	}
	return false
}
