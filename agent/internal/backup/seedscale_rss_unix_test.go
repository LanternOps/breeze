//go:build !windows

package backup

import (
	"fmt"
	"os"
	"runtime"
	"syscall"
	"time"
)

type seedScaleStamp = time.Time

func seedScaleNow() seedScaleStamp { return time.Now() }

func seedScaleSeconds(start, end seedScaleStamp) float64 { return end.Sub(start).Seconds() }

// seedScaleRSSBytes is the process's peak resident set size from getrusage
// (ru_maxrss is bytes on darwin, KiB on Linux). 0 if unavailable.
func seedScaleRSSBytes() uint64 {
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil || ru.Maxrss <= 0 {
		return 0
	}
	if runtime.GOOS == "darwin" {
		return uint64(ru.Maxrss)
	}
	return uint64(ru.Maxrss) * 1024
}

func seedScaleSparse(f *os.File, size int64) error { return f.Truncate(size) }

func seedScaleCapacity(dir string, bytes, inodes uint64) error {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return err
	}
	free := uint64(stat.Bavail) * uint64(stat.Bsize)
	if free < bytes || uint64(stat.Ffree) < inodes {
		return fmt.Errorf("%s: need %d bytes and %d free inodes, have %d bytes and %d free inodes", dir, bytes, inodes, free, stat.Ffree)
	}
	return nil
}
