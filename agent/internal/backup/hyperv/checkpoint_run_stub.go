//go:build !windows

package hyperv

import (
	"context"
	"time"
)

// Non-Windows stubs of the checkpoint backup runners (checkpoint_run_windows.go).

// ProbeCheckpointVM is a stub for non-Windows platforms.
func ProbeCheckpointVM(ctx context.Context, vmName string) (CheckpointProbe, error) {
	return CheckpointProbe{}, ErrHyperVNotSupported
}

// CreateBackupCheckpoint is a stub for non-Windows platforms.
func CreateBackupCheckpoint(ctx context.Context, r CheckpointRequest) (CreatedCheckpoint, error) {
	return CreatedCheckpoint{}, ErrHyperVNotSupported
}

// FindOwnedCheckpoint is a stub for non-Windows platforms.
func FindOwnedCheckpoint(ctx context.Context, vmID, name string) (CheckpointCandidate, error) {
	return CheckpointCandidate{}, ErrHyperVNotSupported
}

// CaptureCheckpoint is a stub for non-Windows platforms.
func CaptureCheckpoint(ctx context.Context, vmID, checkpointID string) (CapturedCheckpoint, error) {
	return CapturedCheckpoint{}, ErrHyperVNotSupported
}

// DeleteBackupCheckpoint is a stub for non-Windows platforms.
func DeleteBackupCheckpoint(ctx context.Context, vmID, checkpointID, expectedName string, notBefore time.Time) (CheckpointDeletion, error) {
	return CheckpointDeletion{}, ErrHyperVNotSupported
}

// CheckpointMerging is a stub for non-Windows platforms.
func CheckpointMerging(ctx context.Context, vmID string, leafPaths []string) (CheckpointMergeStatus, error) {
	return CheckpointMergeStatus{}, ErrHyperVNotSupported
}

// RestoreCheckpointType is a stub for non-Windows platforms.
func RestoreCheckpointType(ctx context.Context, vmID, checkpointType string) (CheckpointTypeRestore, error) {
	return CheckpointTypeRestore{}, ErrHyperVNotSupported
}
