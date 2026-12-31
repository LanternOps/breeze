//go:build !linux && !darwin && !windows

package securefs

import (
	"os"
	"path/filepath"
)

// inspect gives no identity here, so names decide (Item.ID.Known is false).
func inspect(base, relative string) (Item, error) {
	if err := rejectLinkedPath(base, filepath.Dir(relative), false); err != nil {
		return Item{}, err
	}
	return itemAt(filepath.Join(base, relative))()
}

func itemAt(path string) func() (Item, error) {
	return func() (Item, error) {
		info, err := os.Lstat(path)
		if err != nil {
			return Item{}, err
		}
		item := Item{Size: info.Size(), ModTime: info.ModTime().UnixNano()}
		switch {
		case info.Mode().IsRegular():
			item.Kind = ItemFile
		case info.IsDir():
			item.Kind = ItemDir
		case info.Mode()&os.ModeSymlink != 0:
			item.Kind = ItemLink
		}
		return item, nil
	}
}

func openFolder(base, relative string) (*os.File, error) {
	if err := rejectLinkedPath(base, relative, false); err != nil {
		return nil, err
	}
	return os.Open(filepath.Join(base, relative))
}
