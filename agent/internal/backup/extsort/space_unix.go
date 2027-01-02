//go:build !windows

package extsort

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
	"syscall"
)

func lockFile(f *os.File) error {
	err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
		return ErrLockBusy
	}
	return err
}

func Available(dir string) (uint64, uint64, error) {
	var st syscall.Statfs_t
	err := syscall.Statfs(dir, &st)
	return uint64(st.Bavail) * uint64(st.Bsize), uint64(st.Blocks) * uint64(st.Bsize), err
}

func IsFull(err error) bool { return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) }

func reparse(fi os.FileInfo) bool { return fi.Mode()&os.ModeSymlink != 0 }
