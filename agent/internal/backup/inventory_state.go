package backup

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func inventoryDir(state, layout string) string {
	return filepath.Join(state, fmt.Sprintf("inventory-%x", sha256.Sum256([]byte(layout))))
}

// Serialize opens and removals across layouts, including the interval
// between releasing a layout's lock and removing its lock file.
func lockInventoryState(state string) (func(), error) {
	if _, err := TrustedStateDir(state); err != nil {
		return nil, err
	}
	return AcquireFileLock(filepath.Join(state, "inventory.lock"))
}

// Hold the state lock only until the layout lock protects this directory.
func lockInventoryLayout(state, dir string) (func(), error) {
	unlock, err := lockInventoryState(state)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if _, err := TrustedStateDir(dir); err != nil {
		return nil, err
	}
	return AcquireFileLock(filepath.Join(dir, "inventory.lock"))
}

// RemoveInventory drops the layout cache after a series ends.
func RemoveInventory(state, layout string) error {
	release, err := lockInventoryState(state)
	if err != nil {
		return err
	}
	defer release()
	return removeInventoryDir(inventoryDir(state, layout))
}

func removeInventoryDir(dir string) error {
	if _, err := os.Lstat(dir); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	if _, err := TrustedStateDir(dir); err != nil {
		return err
	}
	lock := filepath.Join(dir, "inventory.lock")
	release, err := AcquireFileLock(lock)
	if err != nil {
		return err
	}
	err = removeInventoryFiles(dir)
	release()
	if err != nil {
		return err
	}
	if err := os.Remove(lock); err != nil {
		return err
	}
	return os.Remove(dir)
}

// Delete only known regular files. Never traverse subdirectories or links.
func removeInventoryFiles(dir string) error {
	var files []string
	for _, name := range seedinventory.StateFiles() {
		path := filepath.Join(dir, name)
		exists, err := LstatRegularOrMissing(path)
		if err != nil {
			return err
		}
		if exists {
			files = append(files, path)
		}
	}
	for _, path := range files {
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	return nil
}
