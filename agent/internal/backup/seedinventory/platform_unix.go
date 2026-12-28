//go:build !windows

package seedinventory

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func available(dir *os.File) (uint64, uint64, error) {
	var st syscall.Statfs_t
	err := syscall.Fstatfs(int(dir.Fd()), &st)
	runtime.KeepAlive(dir)
	return uint64(st.Bavail) * uint64(st.Bsize), uint64(st.Blocks) * uint64(st.Bsize), err
}

func isFull(err error) bool { return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) }

func reparse(fi os.FileInfo) bool { return fi.Mode()&os.ModeSymlink != 0 }

func directoryTag(*os.File, os.FileInfo) (uint32, error) { return 0, nil }

func identity(_ string, fi os.FileInfo) (uint64, [16]byte, error) {
	st := fi.Sys().(*syscall.Stat_t)
	var id [16]byte
	order.PutUint64(id[:], uint64(st.Ino))
	return uint64(st.Dev), id, nil
}

func observedDirectory(_ *os.File, _ string, fi os.FileInfo) (directoryID, error) {
	return openedDirectoryID(nil, fi)
}

func openedDirectoryID(_ *os.File, fi os.FileInfo) (directoryID, error) {
	volume, file, err := identity("", fi)
	return directoryID{volume, file}, err
}

func openDirectory(root, rel string) (*os.File, error) {
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	fd, err := unix.Open(root, flags, 0)
	if err != nil {
		return nil, err
	}
	if rel != "" {
		for part := range strings.SplitSeq(rel, "/") {
			next, e := unix.Openat(fd, part, flags, 0)
			_ = unix.Close(fd)
			if e != nil {
				return nil, e
			}
			fd = next
		}
	}
	return os.NewFile(uintptr(fd), filepath.Join(root, rel)), nil
}

// DirEntry.Info may have resolved the name through a replaced ancestor.
// Confirm the same inode is still present under the handle we listed.
func verifyEntry(parent *os.File, name string, fi os.FileInfo) error {
	defer runtime.KeepAlive(parent)
	var st unix.Stat_t
	if err := unix.Fstatat(int(parent.Fd()), name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return err
	}
	got := fi.Sys().(*syscall.Stat_t)
	if st.Dev != got.Dev || st.Ino != got.Ino {
		return errors.New("entry identity changed")
	}
	return nil
}
