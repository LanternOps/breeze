//go:build !windows

package bmr

import (
	"os"
	"syscall"
)

// What differs on Windows (link_kind_windows.go). Vars for tests.
var (
	linkOpensFolder = func(string) bool { return true }
	symlinkFolderFn = func(target, path string) error { return symlinkFile(target, path) }
	longNames       = func(path string) string { return path }
)

// folderIdentity tells one folder from another, whatever path leads to it.
func folderIdentity(path string) (id [2]uint64, ok bool) {
	info, err := os.Stat(path)
	if err != nil {
		return id, false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return id, false
	}
	return [2]uint64{uint64(st.Dev), uint64(st.Ino)}, true
}
