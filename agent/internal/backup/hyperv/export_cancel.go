package hyperv

// Stopping an export that was cancelled. Export-VM is a VMMS job: killing the
// powershell.exe that started it does not stop it (lab, 2026-12-03, Windows 11
// Pro 25H2 host: the job kept running and its progress kept rising after the
// client was killed). RequestStateChange(4) on the job does: VMMS ends it and
// deletes its own partial export files.

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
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
// on a Windows 11 Pro 25H2 Hyper-V host, for an Off, a Running and a Saved VM.
const hypervExportJobType = 62

// stopVMExportPrefix starts the stop script's one result line,
// "stopped:<number of export jobs it found and asked to stop>". The script
// writes it as a literal; TestBuildStopVMExportScript pins the two together.
const stopVMExportPrefix = "stopped:"

// buildStopVMExportScript returns a script that asks VMMS to terminate every
// live export job of the VM with ID vmID, waits up to 60 seconds for them to
// end, and prints "stopped:<n>" with the number of jobs it found. It never
// touches another job type (a checkpoint merge, say) or another VM's job.
//
// Jobs are found through the Msvm_AffectedJobElement association from the
// VM's Msvm_ComputerSystem (lab, 2026-12-03: it returns the export job for
// an Off, a Running and a Saved VM). Should it return none, the live export
// jobs of the host are enumerated and only those whose affected element is
// this VM are kept, as a safety net. Finished jobs stay listed as completed
// (7) or terminated (8), so only states 2-6 are live.
func buildStopVMExportScript(vmID string) (string, error) {
	// validVMID admits only a GUID, which escaping leaves unchanged; the
	// escape keeps the literal safe if that check ever loosens.
	if !validVMID(vmID) {
		return "", fmt.Errorf("invalid VM id %q", vmID)
	}
	return fmt.Sprintf(`$ErrorActionPreference = 'Stop'
$ns = 'root\virtualization\v2'
$vmId = '%s'
function Test-LiveExportJob($j) { $j.JobType -eq %d -and $j.JobState -in 2,3,4,5,6 }
function Get-LiveExportJobs {
  $cs = Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "Name='$vmId'"
  if ($cs) {
    $jobs = @(Get-CimAssociatedInstance -InputObject $cs -Association Msvm_AffectedJobElement -ResultClassName Msvm_ConcreteJob |
      Where-Object { Test-LiveExportJob $_ })
    if ($jobs.Count -gt 0) { return $jobs }
  }
  foreach ($j in @(Get-CimInstance -Namespace $ns -ClassName Msvm_ConcreteJob)) {
    if (-not (Test-LiveExportJob $j)) { continue }
    $affected = @(Get-CimAssociatedInstance -InputObject $j -Association Msvm_AffectedJobElement -ResultClassName Msvm_ComputerSystem -ErrorAction SilentlyContinue)
    if (@($affected | Where-Object { $_.Name -eq $vmId }).Count -gt 0) { $j }
  }
}
# Always wrap the call in @(): in Windows PowerShell 5.1 a function that
# returns exactly one CimInstance unrolls to that instance, whose .Count is
# $null, not 1.
$jobs = @(Get-LiveExportJobs)
foreach ($j in $jobs) { [void](Invoke-CimMethod -InputObject $j -MethodName RequestStateChange -Arguments @{ RequestedState = [uint16]4 }) }
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $deadline) {
  $live = @(Get-LiveExportJobs)
  if ($live.Count -eq 0) { 'stopped:' + $jobs.Count; return }
  Start-Sleep -Seconds 2
}
throw 'the Hyper-V export job did not stop within 60 seconds'`, psscript.EscapeSingleQuoted(vmID), hypervExportJobType), nil
}

// parseStopVMExportOutput reads the stop script's job count from the last
// "stopped:<n>" line of out (runPSContext returns stdout and stderr
// combined). Output without one is an error: the stop is not confirmed.
func parseStopVMExportOutput(out string) (int, error) {
	for _, line := range slices.Backward(strings.Split(strings.TrimSpace(out), "\n")) {
		line = strings.TrimSpace(line)
		rest, ok := strings.CutPrefix(line, stopVMExportPrefix)
		if !ok {
			continue
		}
		n, err := strconv.Atoi(rest)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("the Hyper-V export job stop reported %q, not a job count", line)
		}
		return n, nil
	}
	return 0, fmt.Errorf("the Hyper-V export job stop did not report how many jobs it stopped: %q", strings.TrimSpace(out))
}
