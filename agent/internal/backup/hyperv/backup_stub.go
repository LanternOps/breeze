//go:build !windows

package hyperv

import "context"

// ExportVM is a stub for non-Windows platforms.
func ExportVM(ctx context.Context, vmName, exportPath, consistencyType string) (*BackupResult, error) {
	return nil, ErrHyperVNotSupported
}
