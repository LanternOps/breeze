//go:build windows

package procident

import (
	"strconv"

	"golang.org/x/sys/windows/registry"
)

// BootID is the kernel's boot counter, which Windows (8 and later) increments
// on every boot. "" when it cannot be read; callers then fall back to uptime.
func BootID() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer func() { _ = k.Close() }()
	id, _, err := k.GetIntegerValue("BootId")
	if err != nil {
		return ""
	}
	return "windows:" + strconv.FormatUint(id, 10)
}
