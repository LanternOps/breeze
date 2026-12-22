package volinfo

import (
	"sort"
	"strings"

	"github.com/shirou/gopsutil/v3/disk"
)

// partitions is disk.Partitions, indirected for tests.
var partitions = disk.Partitions

// nonMeasurableFsTypes never carry reclaimable or usable space, and sampling
// them costs a syscall each. Kept deliberately short: a volume wrongly included
// only costs one read, while one wrongly excluded is silently never considered.
var nonMeasurableFsTypes = []string{
	"squashfs", "tmpfs", "devtmpfs", "devfs", "overlay", "iso9660", "udf", "cdfs", "proc", "sysfs", "autofs",
}

// FixedMounts lists this host's mount points (drive letters on Windows) that
// hold a real filesystem, one per backing device, sorted.
//
// gopsutil's Windows implementation returns the drives it DID enumerate
// alongside a non-fatal warnings aggregate (an empty card reader is enough to
// populate it), so an error with a non-empty list is a partial answer, not a
// failure: it returns the list and a nil error. Only an error with nothing
// enumerated is returned.
//
// Removable and network drives can appear here on Windows; callers that need
// local fixed disks only filter with IsFixedDrive.
func FixedMounts() ([]string, error) {
	parts, err := partitions(false)
	if err != nil && len(parts) == 0 {
		return nil, err
	}
	return FixedMountsFrom(parts), nil
}

// FixedMountsFrom is FixedMounts over an already-read partition list.
//
// Bind-mounted filesystems collapse to one representative mount per backing
// Device (issue #6483): a btrfs host commonly exposes one subvolume per bind
// mount under the SAME block device, and every one measures identical free
// space. A partition with no Device (some virtual/synthetic mounts) is never
// deduped against another empty-Device partition, since there is no real
// identity to key on.
func FixedMountsFrom(partitions []disk.PartitionStat) []string {
	seenMounts := make(map[string]bool, len(partitions))
	seenDevices := make(map[string]bool, len(partitions))
	mounts := make([]string, 0, len(partitions))
	for _, partition := range partitions {
		if partition.Mountpoint == "" || seenMounts[partition.Mountpoint] {
			continue
		}
		skip := false
		for _, fsType := range nonMeasurableFsTypes {
			if strings.HasPrefix(strings.ToLower(partition.Fstype), fsType) {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		if partition.Device != "" {
			if seenDevices[partition.Device] {
				continue
			}
			seenDevices[partition.Device] = true
		}
		seenMounts[partition.Mountpoint] = true
		mounts = append(mounts, partition.Mountpoint)
	}
	sort.Strings(mounts)
	return mounts
}
