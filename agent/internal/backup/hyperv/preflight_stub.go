//go:build !windows

package hyperv

import "context"

// EstimateExport is a stub for non-Windows platforms.
func EstimateExport(ctx context.Context, vmName string) (ExportEstimate, error) {
	return ExportEstimate{}, ErrHyperVNotSupported
}

// DefaultVirtualHardDiskPath is a stub for non-Windows platforms.
func DefaultVirtualHardDiskPath() (string, error) {
	return "", ErrHyperVNotSupported
}

// DefaultVirtualMachinePath is a stub for non-Windows platforms.
func DefaultVirtualMachinePath() (string, error) {
	return "", ErrHyperVNotSupported
}
