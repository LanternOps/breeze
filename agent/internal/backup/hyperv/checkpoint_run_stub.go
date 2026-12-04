//go:build !windows

package hyperv

import "context"

// Non-Windows stubs of the checkpoint backup runners (checkpoint_run_windows.go).

// ProbeCheckpointVM is a stub for non-Windows platforms.
func ProbeCheckpointVM(ctx context.Context, vmName string) (CheckpointProbe, error) {
	return CheckpointProbe{}, ErrHyperVNotSupported
}
