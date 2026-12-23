//go:build windows

package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// Vars for tests, as in link_kind_other.go.
var (
	linkOpensFolder = isFolderLink
	symlinkFolderFn = createFolderLink
	longNames       = expandShortNames
)

// isFolderLink reports whether the symlink at path was created as a link to
// a folder. Only such a link opens the folder it leads to.
func isFolderLink(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0
}

// symlinkUnprivileged is SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE, which
// x/sys/windows does not export.
const symlinkUnprivileged = 0x2

// createFolderLink is os.Symlink for a link to a folder that may be missing.
func createFolderLink(target, path string) error {
	target = filepath.FromSlash(target)
	fail := func(err error) error {
		return &os.LinkError{Op: "symlink", Old: target, New: path, Err: err}
	}
	to, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return fail(err)
	}
	full := path
	if len(full) >= 248 && filepath.IsAbs(full) && !strings.HasPrefix(full, `\\`) {
		full = `\\?\` + filepath.Clean(full) // Windows before 10 (1703) needs it.
	}
	at, err := windows.UTF16PtrFromString(full)
	if err != nil {
		return fail(err)
	}
	err = windows.CreateSymbolicLink(at, to, windows.SYMBOLIC_LINK_FLAG_DIRECTORY|symlinkUnprivileged)
	if err != nil { // Windows before 10 (1703) does not know the second flag.
		err = windows.CreateSymbolicLink(at, to, windows.SYMBOLIC_LINK_FLAG_DIRECTORY)
	}
	if err != nil {
		return fail(err)
	}
	return nil
}

// expandShortNames spells path with long names (`C:\PROGRA~1` is
// `C:\Program Files`), as far as it exists.
func expandShortNames(path string) string {
	rest := ""
	for dir := path; ; dir = filepath.Dir(dir) {
		if long, err := longPathName(dir); err == nil {
			return filepath.Join(long, rest)
		}
		if dir == filepath.Dir(dir) {
			return path
		}
		rest = filepath.Join(filepath.Base(dir), rest)
	}
}

func longPathName(path string) (string, error) {
	from, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	buf := make([]uint16, 512)
	for {
		n, err := windows.GetLongPathName(from, &buf[0], uint32(len(buf)))
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			return windows.UTF16ToString(buf[:n]), nil
		}
		buf = make([]uint16, n+1)
	}
}
