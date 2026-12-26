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
	at, err := windows.UTF16PtrFromString(longPath(path))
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

// longPath is path in the form that has no limit of 260 characters.
func longPath(path string) string {
	if len(path) >= 248 && filepath.IsAbs(path) && !strings.HasPrefix(path, `\\`) {
		return `\\?\` + filepath.Clean(path) // Windows before 10 (1703) needs it.
	}
	return path
}

// identity tells one file or folder from another, whatever path leads to it.
func identity(path string) (id [2]uint64, ok bool) {
	name, err := windows.UTF16PtrFromString(longPath(path))
	if err != nil {
		return id, false
	}
	h, err := windows.CreateFile(name, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return id, false
	}
	defer func() { _ = windows.CloseHandle(h) }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return id, false
	}
	return [2]uint64{uint64(info.VolumeSerialNumber), uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)}, true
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
	full := longPath(path)
	from, err := windows.UTF16PtrFromString(full)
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
			long := windows.UTF16ToString(buf[:n])
			if full != path {
				long = strings.TrimPrefix(long, `\\?\`)
			}
			return long, nil
		}
		buf = make([]uint16, n+1)
	}
}

// isVolumeRoot reports whether the folder at path, no link, is the root of a
// volume: that of a drive or share, or a folder that a volume is mounted at.
func isVolumeRoot(path string) bool {
	path = filepath.Clean(path)
	if path == filepath.Dir(path) {
		return true
	}
	name, err := windows.UTF16PtrFromString(longPath(path))
	if err != nil {
		return false
	}
	buf := make([]uint16, len(path)+windows.MAX_PATH)
	if err := windows.GetVolumePathName(name, &buf[0], uint32(len(buf))); err != nil {
		return false
	}
	root := strings.TrimPrefix(windows.UTF16ToString(buf), `\\?\`)
	return strings.EqualFold(filepath.Clean(root), strings.TrimPrefix(path, `\\?\`))
}
