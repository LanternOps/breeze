//go:build linux || darwin

package securefs

import (
	"encoding/binary"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func inspect(base, relative string) (Item, error) {
	baseFD, err := openAbsoluteDir(base, false, 0)
	if err != nil {
		return Item{}, err
	}
	defer func() { _ = unix.Close(baseFD) }()
	parentFD, err := openRelativeDir(baseFD, filepath.Dir(relative), false, 0)
	if err != nil {
		return Item{}, err
	}
	defer func() { _ = unix.Close(parentFD) }()
	return itemAt(parentFD, filepath.Base(relative))()
}

func itemAt(parentFD int, name string) func() (Item, error) {
	return func() (Item, error) {
		var stat unix.Stat_t
		if err := unix.Fstatat(parentFD, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			return Item{}, err
		}
		return itemOf(&stat), nil
	}
}

func itemOfDir(fd int) func() (Item, error) {
	return func() (Item, error) {
		var stat unix.Stat_t
		if err := unix.Fstat(fd, &stat); err != nil {
			return Item{}, err
		}
		return itemOf(&stat), nil
	}
}

func itemOf(stat *unix.Stat_t) Item {
	item := Item{Size: stat.Size, ModTime: unix.TimespecToNsec(stat.Mtim)}
	item.ID.Volume = uint64(stat.Dev)
	binary.LittleEndian.PutUint64(item.ID.Index[:], stat.Ino)
	switch stat.Mode & unix.S_IFMT {
	case unix.S_IFREG:
		item.Kind = ItemFile
	case unix.S_IFDIR:
		item.Kind = ItemDir
	case unix.S_IFLNK:
		item.Kind = ItemLink
	}
	return item
}

func openFolder(base, relative string) (*os.File, error) {
	baseFD, err := openAbsoluteDir(base, false, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = unix.Close(baseFD) }()
	fd, err := openRelativeDir(baseFD, relative, false, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), relative), nil
}
