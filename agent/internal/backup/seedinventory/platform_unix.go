//go:build !windows

package seedinventory

import (
	"errors"
	"os"
	"syscall"
)

func available(dir string) (uint64, uint64, error) {
	var st syscall.Statfs_t
	err := syscall.Statfs(dir, &st)
	return uint64(st.Bavail) * uint64(st.Bsize), uint64(st.Blocks) * uint64(st.Bsize), err
}

func isFull(err error) bool { return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) }

func reparse(fi os.FileInfo) bool { return fi.Mode()&os.ModeSymlink != 0 }

func identity(_ string, fi os.FileInfo) (uint64, [16]byte, error) {
	st := fi.Sys().(*syscall.Stat_t)
	var id [16]byte
	order.PutUint64(id[:], uint64(st.Ino))
	return uint64(st.Dev), id, nil
}
