//go:build !windows

package hyperv

import "context"

// Non-Windows stubs of the checkpoint import runners (checkpoint_import_windows.go).

// ImportCheckpointTree is a stub for non-Windows platforms.
func ImportCheckpointTree(ctx context.Context, p CheckpointImportParams) (vmID string, err error) {
	return "", ErrHyperVNotSupported
}

// FinishCheckpointImport is a stub for non-Windows platforms.
func FinishCheckpointImport(ctx context.Context, vmID string, p CheckpointImportParams) (*RestoreResult, error) {
	return nil, ErrHyperVNotSupported
}

// RemoveImportedVM is a stub for non-Windows platforms.
func RemoveImportedVM(ctx context.Context, vmID, dest string) (vmRemoved, destRemoved bool, err error) {
	return false, false, ErrHyperVNotSupported
}

// FindVMsUnder is a stub for non-Windows platforms.
func FindVMsUnder(ctx context.Context, dest string) ([]string, error) {
	return nil, ErrHyperVNotSupported
}
