//go:build windows

package volinfo

import (
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// VolumeRoot is the mount point of the volume holding dir, with a trailing
// backslash: D:\mnt\data\ for any path under a volume mounted at D:\mnt\data.
func VolumeRoot(dir string) (string, error) {
	existing, err := NearestExistingDir(dir)
	if err != nil {
		return "", err
	}
	p, err := windows.UTF16PtrFromString(existing)
	if err != nil {
		return "", err
	}
	buf := make([]uint16, windows.MAX_LONG_PATH)
	if err := windows.GetVolumePathName(p, &buf[0], uint32(len(buf))); err != nil {
		return "", fmt.Errorf("GetVolumePathNameW %s: %w", existing, err)
	}
	return windows.UTF16ToString(buf), nil
}

// IsSystemVolume reports whether root is the volume holding the Windows
// directory. When that cannot be determined it answers true, so callers apply
// their stricter system-volume rules. A bare drive ("C:") names that drive's
// root.
func IsSystemVolume(root string) bool {
	if len(root) == 2 && root[1] == ':' {
		root += `\`
	}
	windir, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return true
	}
	system, err := VolumeRoot(windir)
	if err != nil {
		return true
	}
	return strings.EqualFold(filepath.Clean(root), filepath.Clean(system))
}

// IsFixedDrive reports whether root (a drive such as "D:" or "D:\", or a
// volume mount folder) is a local fixed disk: not removable, network, optical
// or RAM. A root whose type cannot be read is not fixed.
func IsFixedDrive(root string) bool {
	if !strings.HasSuffix(root, `\`) {
		root += `\`
	}
	p, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return false
	}
	return windows.GetDriveType(p) == windows.DRIVE_FIXED
}

// usage reads the bytes free to the caller (quota-aware, as the rebuild engine
// always has) and the volume's total size.
func usage(dir string) (free, total int64, err error) {
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return 0, 0, err
	}
	var avail, size, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(p, &avail, &size, &totalFree); err != nil {
		return 0, 0, fmt.Errorf("GetDiskFreeSpaceExW %s: %w", dir, err)
	}
	return int64(avail), int64(size), nil
}
