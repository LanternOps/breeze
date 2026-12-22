//go:build !windows

package procident

import (
	"os"
	"strings"
)

// BootID is the kernel's boot id where it has one (Linux); "" elsewhere, and
// callers then fall back to uptime.
func BootID() string {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	if id := strings.TrimSpace(string(b)); id != "" {
		return "linux:" + id
	}
	return ""
}
