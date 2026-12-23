//go:build windows

package bmr

import (
	"os"
	"syscall"
)

// linkOpensFolder reports whether names below the symlink at path can be
// opened once it leads to a folder. Windows allows it only for a link that
// was created as a link to a folder.
func linkOpensFolder(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0
}
