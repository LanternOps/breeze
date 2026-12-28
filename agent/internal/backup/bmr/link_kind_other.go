//go:build !windows

package bmr

import (
	"os"
	"path/filepath"
	"syscall"
)

// What differs on Windows (link_kind_windows.go). Vars for tests.
var (
	linkOpensFolder = func(string) bool { return true }
	symlinkFolderFn = func(target, path string) error { return symlinkFile(target, path) }
	longNames       = func(path string) string { return path }
)

// identity tells one file or folder from another, whatever path leads to it.
func identity(path string) (id [2]uint64, ok bool) {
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

// isVolumeRoot reports whether the folder at path, no link, is the root of a
// file system: another one than that of the folder above it.
func isVolumeRoot(path string) bool {
	if path == filepath.Dir(path) {
		return true
	}
	folder, ok := identity(path)
	above, okAbove := identity(filepath.Dir(path))
	return ok && okAbove && folder[0] != above[0]
}
