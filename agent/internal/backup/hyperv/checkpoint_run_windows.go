//go:build windows

package hyperv

import (
	"context"
	"fmt"
	"time"
)

// Windows runners of the checkpoint backup: each builds its script with a
// platform-neutral builder, runs it under runPSContext and parses the output.
// checkpoint_run_stub.go holds their non-Windows stubs.

// checkpointProbeTimeout bounds the probe: about a minute of write-rate
// samples plus the chain and CIM reads, never a hung backup.
const checkpointProbeTimeout = 3 * time.Minute

// ProbeCheckpointVM probes the VM named exactly vmName for a checkpoint
// backup. A missing or ambiguous VM wraps ErrVMNotFound or ErrVMAmbiguous.
func ProbeCheckpointVM(ctx context.Context, vmName string) (CheckpointProbe, error) {
	script, err := buildCheckpointProbeScript(vmName)
	if err != nil {
		return CheckpointProbe{}, err
	}
	out, err := runPSContext(ctx, script, checkpointProbeTimeout)
	if err != nil {
		return CheckpointProbe{}, fmt.Errorf("probe VM %q for a checkpoint backup: %w", vmName, err)
	}
	return parseCheckpointProbe(out)
}

// CreateBackupCheckpoint creates the backup checkpoint r (see
// buildCreateBackupCheckpointScript). It does not start once ctx is done and,
// once started, is not killed by ctx (runUncancelled). A
// *CheckpointCreateIncompleteError carries the id of a checkpoint that exists
// but must be deleted. A failure whose outcome Hyper-V did not report (the
// timeout, or no output of the script's own) wraps
// ErrCheckpointCreateOutcomeUnknown: the checkpoint may still appear.
func CreateBackupCheckpoint(ctx context.Context, r CheckpointRequest) (CreatedCheckpoint, error) {
	return createBackupCheckpointWith(ctx, runPSContext, r)
}

// FindOwnedCheckpoint counts VM vmID's checkpoints named exactly name and
// reports the first; the caller decides whether it is provably its own.
func FindOwnedCheckpoint(ctx context.Context, vmID, name string) (CheckpointCandidate, error) {
	return findOwnedCheckpointWith(ctx, runPSContext, vmID, name)
}

// CaptureCheckpoint reads the upload set of checkpoint checkpointID of VM vmID.
func CaptureCheckpoint(ctx context.Context, vmID, checkpointID string) (CapturedCheckpoint, error) {
	return captureCheckpointWith(ctx, runPSContext, vmID, checkpointID)
}

// DeleteBackupCheckpoint removes checkpoint checkpointID of VM vmID by id. Not
// killed by ctx once started.
func DeleteBackupCheckpoint(ctx context.Context, vmID, checkpointID, expectedName string, notBefore time.Time) (CheckpointDeletion, error) {
	return deleteBackupCheckpointWith(ctx, runPSContext, vmID, checkpointID, expectedName, notBefore)
}

// CheckpointMerging reports whether the merge of a deleted checkpoint whose
// differencing disks were leafPaths is still running on VM vmID.
func CheckpointMerging(ctx context.Context, vmID string, leafPaths []string) (CheckpointMergeStatus, error) {
	return checkpointMergingWith(ctx, runPSContext, vmID, leafPaths)
}

// RestoreCheckpointType puts VM vmID's checkpoint type back to checkpointType
// when it differs. Not killed by ctx once started.
func RestoreCheckpointType(ctx context.Context, vmID, checkpointType string) (CheckpointTypeRestore, error) {
	return restoreCheckpointTypeWith(ctx, runPSContext, vmID, checkpointType)
}
