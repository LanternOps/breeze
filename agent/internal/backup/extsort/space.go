// Package extsort supplies stable bounded sorts and the merge used by seed inventories.
package extsort

import (
	"errors"
	"fmt"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"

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
	return WriteErrorWithFreeSpace(dir, need, err, Available)
}

// WriteErrorWithFreeSpace allows callers to measure a pinned volume even on write failure.
func WriteErrorWithFreeSpace(dir string, need uint64, err error, probe FreeSpace) error {
	if IsFull(err) {
		free, _, _ := probe(dir)
		return errors.Join(diskFull(dir, need, free), err)
	}
	return err
}

const (
	runPrefix = ".breeze-run-"
	lockName  = ".breeze-sort.lock"
)

// Dir owns one exclusive spill workspace shared by related sorts. A clean
// workspace needs no lock or writes until the first spill. The lock file
// itself is permanent so contenders always lock the same inode.
//
// A Dir from Open reaches its files by pathname. A Dir from OpenInRoot
// reaches them only through the caller's *os.Root handle: run names are
// then relative to that handle.
type Dir struct {
	path    string
	root    *os.Root
	free    FreeSpace
	lock    *os.File
	files   map[string]bool
	readers atomic.Int64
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
	return (&Dir{path: path, free: free, files: make(map[string]bool)}).recover()
}

// OpenInRoot is OpenWithFreeSpace for a directory the caller has already
// opened as root. The lock and every run file are created, reopened and
// removed relative to root's handle, never by resolving a pathname again, so
// renaming the directory or planting a link at its old name cannot redirect
// them. path names the directory in errors and is where free space is
// measured (statfs writes and deletes nothing). The caller keeps ownership
// of root and closes it after Close.
func OpenInRoot(root *os.Root, path string, free FreeSpace) (*Dir, error) {
	if root == nil {
		return nil, errors.New("spool directory root is required")
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("relative spool directory")
	}
	d := &Dir{path: path, root: root, free: free, files: make(map[string]bool)}
	if err := d.checkPrivate(); err != nil {
		return nil, err
	}
	return d.recover()
}

// recover takes the lock at once when a crashed run left files behind, so
// they are reclaimed before anything else is written.
func (d *Dir) recover() (*Dir, error) {
	names, err := d.list()
	if err != nil {
		return nil, err
	}
	for _, name := range names {
		if strings.HasPrefix(name, runPrefix) {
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
	if err := d.checkPrivate(); err != nil {
		return err
	}
	if info, err := d.lstat(lockName); err == nil {
		if !info.Mode().IsRegular() || reparse(info) {
			return errors.New("unsafe spool lock")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := d.openLock()
	if err != nil {
		return WriteError(d.path, 1, err)
	}
	if err := lockFile(f); err != nil {
		return errors.Join(err, f.Close())
	}
	d.lock = f
	names, err := d.list()
	if err != nil {
		return err
	}
	for _, name := range names {
		if !strings.HasPrefix(name, runPrefix) {
			continue
		}
		info, err := d.lstat(name)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || reparse(info) {
			return errors.New("unsafe spool run")
		}
		if err := d.unlink(name); err != nil {
			return err
		}
	}
	return nil
}

// The helpers below are the only file operations a Dir performs. A rooted
// Dir never builds a pathname for them.

func (d *Dir) checkPrivate() error {
	if d.root == nil {
		return securefs.CheckPrivateDir(d.path)
	}
	f, err := d.root.Open(".")
	if err != nil {
		return err
	}
	_, err = securefs.PrivateDirFileInfo(f)
	return errors.Join(err, f.Close())
}

func (d *Dir) list() ([]string, error) {
	if d.root == nil {
		entries, err := os.ReadDir(d.path)
		if err != nil {
			return nil, err
		}
		names := make([]string, len(entries))
		for i, e := range entries {
			names[i] = e.Name()
		}
		return names, nil
	}
	f, err := d.root.Open(".")
	if err != nil {
		return nil, err
	}
	names, err := f.Readdirnames(-1)
	return names, errors.Join(err, f.Close())
}

func (d *Dir) lstat(name string) (os.FileInfo, error) {
	if d.root == nil {
		return os.Lstat(filepath.Join(d.path, name))
	}
	return d.root.Lstat(name)
}

func (d *Dir) openLock() (*os.File, error) {
	if d.root == nil {
		return os.OpenFile(filepath.Join(d.path, lockName), os.O_CREATE|os.O_RDWR, 0600)
	}
	f, err := d.root.OpenFile(lockName, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, errors.Join(errors.New("unsafe spool lock"), err, f.Close())
	}
	return f, nil
}

// create makes a new run file. A path Dir names it by its full path, as
// before; a rooted Dir by a name relative to the root.
func (d *Dir) create() (*os.File, string, error) {
	if d.root == nil {
		f, err := os.CreateTemp(d.path, runPrefix+"*")
		if err != nil {
			return nil, "", err
		}
		return f, f.Name(), nil
	}
	for range 10000 {
		name := runPrefix + strconv.FormatUint(uint64(rand.Uint32()), 10)
		f, err := d.root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		return f, name, err
	}
	return nil, "", &fs.PathError{Op: "createtemp", Path: filepath.Join(d.path, runPrefix+"*"), Err: fs.ErrExist}
}

func (d *Dir) open(name string) (*os.File, error) {
	if d.root == nil {
		return os.Open(name)
	}
	return d.root.Open(name)
}

func (d *Dir) unlink(name string) error {
	if d.root == nil {
		return os.Remove(filepath.Join(d.path, name))
	}
	return d.root.Remove(name)
}

func (d *Dir) remove(name string) error {
	var err error
	if d.root == nil {
		err = os.Remove(name)
	} else {
		err = d.root.Remove(name)
	}
	if err != nil {
		return err
	}
	delete(d.files, name)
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
