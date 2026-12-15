// Package extsort supplies stable bounded sorts and the merge used by seed inventories.
package extsort

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/securefs"
)

var ErrDiskFull = errors.New("disk_full")
var ErrLockBusy = errors.New("lock is held by another run")

type FreeSpace func(string) (uint64, uint64, error)

func Spendable(free, total uint64) uint64 {
	reserve := max(uint64(1<<30), total/50)
	return max(free, reserve) - reserve
}

func CheckSpace(dir string, need uint64, free FreeSpace) error {
	if free == nil {
		free = Available
	}
	n, total, err := free(dir)
	if err != nil {
		return err
	}
	if Spendable(n, total) <= need {
		return diskFull(dir, need, n)
	}
	return nil
}

func diskFull(dir string, need, free uint64) error {
	return fmt.Errorf("%w: %s needs %d bytes plus reserve, %d bytes free; nothing was published and the next run resumes", ErrDiskFull, dir, need, free)
}

func WriteError(dir string, need uint64, err error) error {
	if IsFull(err) {
		free, _, _ := Available(dir)
		return errors.Join(diskFull(dir, need, free), err)
	}
	return err
}

const runPrefix = ".breeze-run-"

// Dir owns one exclusive spill workspace shared by related sorts. A clean
// workspace needs no lock or writes until the first spill. The lock file
// itself is permanent so contenders always lock the same inode.
type Dir struct {
	path  string
	free  FreeSpace
	lock  *os.File
	files map[string]bool
}

func Open(path string) (*Dir, error) {
	return OpenWithFreeSpace(path, nil)
}

// OpenWithFreeSpace applies the same free-space probe to every run write.
func OpenWithFreeSpace(path string, free FreeSpace) (*Dir, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("relative spool directory")
	}
	if err := securefs.CheckPrivateDir(path); err != nil {
		return nil, err
	}
	d := &Dir{path: path, free: free, files: make(map[string]bool)}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), runPrefix) {
			if err := d.acquire(); err != nil {
				return nil, errors.Join(err, d.Close())
			}
			break
		}
	}
	return d, nil
}

func (d *Dir) acquire() error {
	if d.lock != nil {
		return nil
	}
	if d.files == nil {
		return os.ErrClosed
	}
	if err := securefs.CheckPrivateDir(d.path); err != nil {
		return err
	}
	name := filepath.Join(d.path, ".breeze-sort.lock")
	if info, err := os.Lstat(name); err == nil {
		if !info.Mode().IsRegular() || reparse(info) {
			return errors.New("unsafe spool lock")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.OpenFile(name, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return WriteError(d.path, 1, err)
	}
	if err := lockFile(f); err != nil {
		return errors.Join(err, f.Close())
	}
	d.lock = f
	entries, err := os.ReadDir(d.path)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), runPrefix) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || reparse(info) {
			return errors.New("unsafe spool run")
		}
		if err := os.Remove(filepath.Join(d.path, e.Name())); err != nil {
			return err
		}
	}
	return nil
}

func (d *Dir) remove(path string) error {
	if err := os.Remove(path); err != nil {
		return err
	}
	delete(d.files, path)
	return nil
}

func (d *Dir) Close() (err error) {
	for name := range d.files {
		err = errors.Join(err, d.remove(name))
	}
	d.files = nil
	if d.lock != nil {
		err = errors.Join(err, d.lock.Close())
		d.lock = nil
	}
	return err
}
