//go:build !windows

package bmr

import (
	"os"
	"syscall"
)

// ownerOf returns the owner of what stands at path, a link itself not
// followed. A var for tests.
var ownerOf = func(path string) string {
	if info, err := os.Lstat(path); err == nil {
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			return recordedOwner(&manifestFileOwner{UID: int(st.Uid)})
		}
	}
	return unknownOwner
}
