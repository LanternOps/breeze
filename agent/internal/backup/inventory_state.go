package backup

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

const inventoryPrefix = "inventory-"

func inventoryDir(state, layout string) string {
	return filepath.Join(state, fmt.Sprintf(inventoryPrefix+"%x", sha256.Sum256([]byte(layout))))
}

// Serialize opens and removals across layouts, including the interval
// between releasing a layout's lock and removing its lock file.
func lockInventoryState(state *os.Root) (func(), error) {
	return lockSeedFile(state, "inventory.lock")
}

// Hold the state lock only until the layout lock protects this directory.
func lockInventoryLayout(state *os.Root, layout string) (*os.Root, func(), error) {
	unlock, err := lockInventoryState(state)
	if err != nil {
		return nil, nil, err
	}
	defer unlock()
	return openLockedLayout(state, inventoryDir("", layout), true)
}

func openLockedLayout(state *os.Root, name string, create bool) (*os.Root, func(), error) {
	dir, err := openStateChild(state, name, create)
	if err != nil {
		return nil, nil, err
	}
	release, err := lockSeedFile(dir, "inventory.lock")
	if err != nil {
		_ = dir.Close()
		return nil, nil, err
	}
	return dir, release, nil
}

// RemoveInventory drops the layout cache after a series ends.
func RemoveInventory(state, layout string) error {
	root, err := openStateRoot(state)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	return removeInventory(root, layout)
}

func removeInventory(state *os.Root, layout string) error {
	_, err := removeInventoryBefore(state, inventoryDir("", layout), nil)
	return err
}

// removeUnownedInventory drops the list in the place of the next one. If its
// owner is unknown, a reconciliation keeps the volumes that the list recorded:
// without them, files of a volume that is missing now would look deleted. The
// volumes of another series can only keep more.
func removeUnownedInventory(state *os.Root, next *SeedBlock, keepVolumes bool) error {
	if !keepVolumes || next.SliceKind != "reconcile" {
		return removeInventory(state, next.LayoutFingerprint)
	}
	dir, unlock, err := lockInventoryLayout(state, next.LayoutFingerprint)
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	defer unlock()
	_, err = removeInventoryFiles(dir, nil, "directories")
	return err
}

// removeOtherInventories drops the saved lists that no owner names, except
// keep. One that cannot go now must not stop the backup: the next run tries
// again. The result is true when none is left.
func removeOtherInventories(state *os.Root, keep string, cutoff *time.Time) (bool, error) {
	entries, err := fs.ReadDir(state.FS(), ".")
	if err != nil {
		return false, err
	}
	all := true
	for _, e := range entries {
		if name := e.Name(); e.IsDir() && name != keep && strings.HasPrefix(name, inventoryPrefix) {
			removed, err := removeInventoryBefore(state, name, cutoff)
			if err != nil {
				log.Warn("failed to remove an old seed inventory", "path", filepath.Join(state.Name(), name), "error", err)
			}
			all = all && removed && err == nil
		}
	}
	return all, nil
}

// Check the last writes of older helpers and interrupted slices under the
// same layout lock as deletion. Lock files themselves are not seed activity.
func removeInventoryBefore(state *os.Root, name string, cutoff *time.Time) (bool, error) {
	release, err := lockInventoryState(state)
	if err != nil {
		return false, err
	}
	defer release()
	dir, unlock, err := openLockedLayout(state, name, false)
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	removed, err := removeInventoryFiles(dir, cutoff)
	unlock()
	if !removed {
		return false, errors.Join(err, dir.Close())
	}
	err = dir.Remove("inventory.lock")
	info, statErr := dir.Stat(".")
	if err := errors.Join(err, statErr, dir.Close()); err != nil {
		return false, err
	}
	current, err := state.Lstat(name)
	if err != nil {
		return false, err
	}
	if isReparsePoint(current) || !os.SameFile(current, info) {
		return false, &StateDirError{Path: name, Reason: "inventory directory changed during cleanup"}
	}
	err = state.Remove(name)
	return err == nil, err
}

// Delete only known regular files. Never traverse subdirectories or links.
func removeInventoryFiles(dir *os.Root, cutoff *time.Time, keep ...string) (bool, error) {
	var files []string
	for _, name := range seedinventory.StateFiles() {
		info, err := dir.Lstat(name)
		exists, err := regularOrMissing(filepath.Join(dir.Name(), name), info, err)
		if err != nil {
			return false, err
		}
		if exists && !slices.Contains(keep, name) {
			if cutoff != nil && info.ModTime().After(*cutoff) {
				return false, nil
			}
			files = append(files, name)
		}
	}
	for _, path := range files {
		if err := dir.Remove(path); err != nil {
			return false, err
		}
	}
	return true, nil
}
