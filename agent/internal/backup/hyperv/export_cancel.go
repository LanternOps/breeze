package hyperv

// Stopping an export that was cancelled. Export-VM is a VMMS job: killing the
// powershell.exe that started it does not stop it (lab, 2026-12-03, Windows 11
// Pro 25H2 host: the job kept running and its progress kept rising after the
// client was killed). RequestStateChange(4) on the job does: VMMS ends it and
// deletes its own partial export files.

import (
	"fmt"
	"time"

	"github.com/breeze-rmm/agent/internal/psscript"
)

// psStepTimeout bounds each export step other than Export-VM itself (resolve,
// state, Save-VM, Start-VM, the job stop), so a hung cmdlet cannot hold a
// backup forever. Export-VM is bounded by its context only.
const psStepTimeout = 5 * time.Minute

// exportCleanupTimeout bounds the cleanup after a cancelled export (stopping
// the job, restarting a VM crash mode saved), which runs on a context the
// cancellation does not reach.
const exportCleanupTimeout = 5 * time.Minute

// hypervExportJobType is the Msvm_ConcreteJob JobType of an Export-VM job
// (caption "Exporting", Cancellable true). Recorded in the lab on 2026-12-03
// on a Windows 11 Pro 25H2 Hyper-V host.
const hypervExportJobType = 62

// buildStopVMExportScript returns a script that asks VMMS to terminate every
// live export job of the VM with ID vmID and waits up to 60 seconds for them
// to end. It never touches another job type (a checkpoint merge, say).
func buildStopVMExportScript(vmID string) (string, error) {
	// validVMID admits only a GUID, which escaping leaves unchanged; the
	// escape keeps the literal safe if that check ever loosens.
	if !validVMID(vmID) {
		return "", fmt.Errorf("invalid VM id %q", vmID)
	}
	return fmt.Sprintf(`$ErrorActionPreference = 'Stop'
$cs = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "Name='%s'"
$live = { @(Get-CimAssociatedInstance -InputObject $cs -Association Msvm_AffectedJobElement -ResultClassName Msvm_ConcreteJob |
  Where-Object { $_.JobType -eq %d -and $_.JobState -in 2,3,4,5,6 }) }
foreach ($j in (& $live)) { [void](Invoke-CimMethod -InputObject $j -MethodName RequestStateChange -Arguments @{ RequestedState = [uint16]4 }) }
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $deadline) { if ((& $live).Count -eq 0) { 'stopped'; return }; Start-Sleep -Seconds 2 }
throw 'the Hyper-V export job did not stop within 60 seconds'`, psscript.EscapeSingleQuoted(vmID), hypervExportJobType), nil
}
