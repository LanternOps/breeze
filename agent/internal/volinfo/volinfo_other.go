//go:build !windows

package volinfo

import "github.com/shirou/gopsutil/v3/disk"

// VolumeRoot is the nearest existing directory at or above dir: off Windows
// there is no drive-letter volume to name, and Hyper-V never runs here.
func VolumeRoot(dir string) (string, error) {
	return NearestExistingDir(dir)
}

// IsSystemVolume is always false off Windows.
func IsSystemVolume(string) bool { return false }

func usage(dir string) (free, total int64, err error) {
	u, err := disk.Usage(dir)
	if err != nil {
		return 0, 0, err
	}
	return int64(u.Free), int64(u.Total), nil
}
