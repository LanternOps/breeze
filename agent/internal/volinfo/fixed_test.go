package volinfo

import (
	"reflect"
	"testing"

	"github.com/shirou/gopsutil/v3/disk"
)

func TestFixedMountsFrom_DedupesByDeviceAndSkipsPseudoFS(t *testing.T) {
	got := FixedMountsFrom([]disk.PartitionStat{
		{Mountpoint: "/data", Device: "/dev/sdb1", Fstype: "ext4"},
		{Mountpoint: "/", Device: "/dev/sda1", Fstype: "ext4"},
		{Mountpoint: "/bind", Device: "/dev/sda1", Fstype: "ext4"},
		{Mountpoint: "/proc", Device: "proc", Fstype: "proc"},
		{Mountpoint: "", Device: "/dev/sdc1", Fstype: "ext4"},
		{Mountpoint: "/", Device: "/dev/sda1", Fstype: "ext4"},
	})
	if want := []string{"/", "/data"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("FixedMountsFrom = %v, want %v", got, want)
	}
}

func TestFixedMountsFrom_PartitionsWithoutDeviceAreNotDeduped(t *testing.T) {
	got := FixedMountsFrom([]disk.PartitionStat{
		{Mountpoint: "/a", Fstype: "ext4"},
		{Mountpoint: "/b", Fstype: "ext4"},
	})
	if want := []string{"/a", "/b"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("FixedMountsFrom = %v, want %v", got, want)
	}
}

// gopsutil's Windows partition list comes back with a warnings aggregate as
// soon as one drive (an empty card reader) cannot be read: the drives it did
// enumerate are still the answer.
func TestFixedMounts_ReturnsAPartialListWithAWarning(t *testing.T) {
	prev := partitions
	t.Cleanup(func() { partitions = prev })
	partitions = func(bool) ([]disk.PartitionStat, error) {
		return []disk.PartitionStat{{Mountpoint: "/x", Device: "/dev/x", Fstype: "ext4"}}, errWarning{}
	}
	got, err := FixedMounts()
	if err != nil || !reflect.DeepEqual(got, []string{"/x"}) {
		t.Fatalf("FixedMounts = %v, %v; want [/x], nil", got, err)
	}
	partitions = func(bool) ([]disk.PartitionStat, error) { return nil, errWarning{} }
	if got, err := FixedMounts(); err == nil || len(got) != 0 {
		t.Fatalf("FixedMounts with nothing enumerated = %v, %v; want an error", got, err)
	}
}

type errWarning struct{}

func (errWarning) Error() string { return "warning: an empty card reader" }
