//go:build !linux

package netguard

// carrierChanges: only Linux counts them where a file read finds them.
func carrierChanges(string) (uint64, bool) { return 0, false }
