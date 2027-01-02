//go:build linux

package netguard

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func liveCarrier(name string, changes uint64) (moved func() bool, closeFile func(), err error) {
	f, err := os.Open(carrierPath(name))
	if err != nil {
		return nil, nil, err
	}
	moved = func() bool {
		var b [24]byte
		n, _ := f.ReadAt(b[:], 0) // io.EOF with every good read
		now, err := strconv.ParseUint(strings.TrimSpace(string(b[:n])), 10, 64)
		return err != nil || now != changes
	}
	return moved, func() { _ = f.Close() }, nil
}

func carrierPath(name string) string { return filepath.Join("/sys/class/net", name, "carrier_changes") }

func carrierChanges(name string) (uint64, bool) {
	raw, err := os.ReadFile(carrierPath(name))
	if err != nil {
		return 0, false
	}
	n, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	return n, err == nil
}
