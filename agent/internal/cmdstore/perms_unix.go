//go:build !windows

package cmdstore

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// secureFile makes an existing store file a plain 0600 file of this process's
// account, or fails.
func secureFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", path)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("%s belongs to another account", path)
	}
	if info.Mode().Perm() == 0o600 {
		return nil
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return err
	}
	if info, err = os.Lstat(path); err != nil {
		return err
	}
	if info.Mode().Perm() != 0o600 {
		return fmt.Errorf("%s keeps mode %o", path, info.Mode().Perm())
	}
	return nil
}

// syncDir makes the renames and removals in dir durable.
func syncDir(dir string) error {
	if err := fault("dir.sync", dir); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	if err := errors.Join(d.Sync(), d.Close()); err != nil {
		return err
	}
	return fault("dir.synced", dir)
}

func isMediaError(err error) bool { return errors.Is(err, syscall.EIO) }
