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
