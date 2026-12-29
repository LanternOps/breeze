//go:build !linux

package netguard

import "errors"

// carrierChanges: only Linux counts them where a file read finds them.
func carrierChanges(string) (uint64, bool) { return 0, false }

func liveCarrier(string, uint64) (moved func() bool, closeFile func(), err error) {
	return nil, nil, errors.ErrUnsupported
}
