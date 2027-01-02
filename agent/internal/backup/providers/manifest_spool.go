package providers

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/securefs"
)

var (
	// ManifestStagingDir supplies the helper's default when a reader has no manager.
	ManifestStagingDir = func() string { return "" }
	// Tests redirect both defaults so reads cannot leave state on the host.
	ManifestHomeDir = os.UserHomeDir
	ManifestDataDir = config.GetDataDir
)

// ManifestSpool uses the journal's staging, home and data fallback order.
// Only the manifest-reads leaf must be private. Installed agents commonly
// have a 0755 data directory shared with other state. On a filesystem
// error return the attempted leaf so disk-full diagnostics name the volume.
func ManifestSpool(stagingDir string) (string, func(), error) {
	parent := stagingDir
	if strings.TrimSpace(parent) == "" {
		parent = ManifestStagingDir()
	}
	if strings.TrimSpace(parent) == "" {
		parent = ManifestDataDir()
		if !config.UserWorkspaceActive() {
			if home, err := ManifestHomeDir(); err == nil && strings.TrimSpace(home) != "" {
				parent = filepath.Join(home, ".breeze")
			}
		}
	}
	dir := filepath.Join(parent, "manifest-reads")
	if !filepath.IsAbs(dir) {
		return "", nil, errors.New("manifest state path must be absolute")
	}
	if _, err := os.Lstat(dir); errors.Is(err, os.ErrNotExist) {
		if err := securefs.EnsurePrivateDir(dir); err != nil {
			return dir, nil, err
		}
	}
	if err := securefs.CheckPrivateDir(dir); err != nil {
		return dir, nil, fmt.Errorf("manifest state: %w", err)
	}
	// Sweep every abandoned slot, even after a concurrent run is followed
	// by a long series of serial runs. Never remove a live reader's slot.
	entries, err := os.ReadDir(dir)
	if err != nil {
		return dir, nil, err
	}
	for _, entry := range entries {
		i, err := strconv.ParseUint(entry.Name(), 10, 64)
		if err != nil || strconv.FormatUint(i, 10) != entry.Name() || !entry.IsDir() {
			continue
		}
		slot := filepath.Join(dir, entry.Name())
		lock, err := trySlot(slot)
		if err != nil {
			return dir, nil, err
		}
		if lock != nil {
			err = os.RemoveAll(slot)
			_ = lock.Close()
			if err != nil {
				return dir, nil, err
			}
		}
	}
	for i := 0; ; i++ {
		slot := filepath.Join(dir, strconv.Itoa(i))
		lock, err := trySlot(slot)
		if err != nil {
			return dir, nil, err
		}
		if lock == nil {
			continue
		}
		cleanup := func() { _ = os.RemoveAll(slot); _ = lock.Close() }
		if err := securefs.EnsurePrivateDir(slot); err != nil {
			cleanup()
			return dir, nil, err
		}
		return slot, cleanup, nil
	}
}

// Lock files persist so concurrent opens always lock the same inode.
func trySlot(slot string) (*os.File, error) {
	lock, err := os.OpenFile(slot+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	busy, err := lockManifestSlot(lock)
	if err != nil {
		_ = lock.Close()
		if busy {
			return nil, nil
		}
		return nil, err
	}
	return lock, nil
}

// CheckManifestSpace reserves no bytes. Check the projected peak first and
// recheck before each part because other processes can consume free space.
func CheckManifestSpace(dir string, needed int64) error {
	free, err := manifestSpace(dir)
	if err != nil {
		return err
	}
	if uint64(needed) > free {
		return spaceError(dir, needed, free)
	}
	return nil
}

func ManifestWriteError(dir string, needed int64, err error) error {
	if !manifestDiskFull(err) {
		return err
	}
	free, _ := manifestSpace(dir)
	return spaceError(dir, needed, free)
}

func spaceError(dir string, needed int64, free uint64) error {
	if needed <= 0 {
		return fmt.Errorf("disk_full: %s, %d bytes free", dir, free)
	}
	return fmt.Errorf("disk_full: %s needs %d bytes, %d bytes free", dir, needed, free)
}
