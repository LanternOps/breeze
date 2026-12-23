//go:build linux

package netguard

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func carrierChanges(name string) (uint64, bool) {
	raw, err := os.ReadFile(filepath.Join("/sys/class/net", name, "carrier_changes"))
	if err != nil {
		return 0, false
	}
	n, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	return n, err == nil
}
