//go:build windows

package cmdstore

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/windows"
)

// secureFile checks that an existing store file is a plain file. Its access
// list is inherited from the directory's, which securefs sets and checks.
func secureFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", path)
	}
	return nil
}

// syncDir has no equivalent on Windows, where NTFS journals renames itself.
func syncDir(dir string) error {
	if err := fault("dir.sync", dir); err != nil {
		return err
	}
	return fault("dir.synced", dir)
}

func isMediaError(err error) bool {
	return errors.Is(err, windows.ERROR_CRC) || errors.Is(err, windows.ERROR_IO_DEVICE) ||
		errors.Is(err, windows.ERROR_FILE_CORRUPT) || errors.Is(err, windows.ERROR_DISK_CORRUPT)
}
