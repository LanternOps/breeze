package hyperv

import (
	"encoding/json"
	"fmt"
	"strings"
)

// ExportEstimate is what Export-VM is expected to write for a VM.
type ExportEstimate struct {
	// Bytes is the virtual disk files' on-disk size plus, when the VM is not
	// Off, its memory (the saved state the export carries).
	Bytes int64
	// VHDPaths are the VM's current virtual disk paths (not its checkpoints'
	// or their parents').
	VHDPaths []string
	// PassThroughDisks counts the VM's current hard disk drives that are
	// not virtual hard disk files (pass-through disks): Export-VM does not
	// copy them.
	PassThroughDisks int
}

// psEstimateSelectVM assigns the single VM whose name equals $name to $vm.
// Unlike psSelectVMByName it does not throw when there is none or more than
// one: it prints a vmSelection marker line and ends the script, so the Go
// side tells "no such VM" from "could not measure it" without reading a
// PowerShell error.
const psEstimateSelectVM = `$found = @(Get-VM | Where-Object { $_.Name -eq $name })
if ($found.Count -eq 0) { [pscustomobject]@{ vmSelection = 'not_found'; vmCount = 0 } | ConvertTo-Json -Compress; return }
if ($found.Count -gt 1) { [pscustomobject]@{ vmSelection = 'ambiguous'; vmCount = $found.Count } | ConvertTo-Json -Compress; return }
$vm = $found[0]
`

// psEstimateExportBody sums, for the VM already selected into $vm, the file
// size of every virtual disk Export-VM copies — the current disks, every
// checkpoint's disks, and each differencing disk's parent chain — and prints
// the result as one JSON line. Only drives backed by a virtual hard disk file
// (.vhd, .vhdx, .avhd, .avhdx, .vhds) are measured; the VM's other current
// drives are counted as pass-through disks, which Export-VM does not copy
// (their Path describes a physical disk and is no file Get-VHD can read).
const psEstimateExportBody = `$isVhd = { param($d) ([string]$d.Path) -match '\.a?vhd[xs]?$' }
$queue = New-Object System.Collections.Queue
Get-VMHardDiskDrive -VM $vm | Where-Object { & $isVhd $_ } | ForEach-Object { $queue.Enqueue($_.Path) }
Get-VMSnapshot -VM $vm | ForEach-Object { Get-VMHardDiskDrive -VMSnapshot $_ } | Where-Object { & $isVhd $_ } | ForEach-Object { $queue.Enqueue($_.Path) }
$seen = @{}
$vhdBytes = [int64]0
while ($queue.Count -gt 0) {
  $p = [string]$queue.Dequeue()
  if ($seen.ContainsKey($p)) { continue }
  $seen[$p] = $true
  $vhd = Get-VHD -Path $p
  $vhdBytes += [int64]$vhd.FileSize
  if ($vhd.ParentPath) { $queue.Enqueue($vhd.ParentPath) }
}
$memoryBytes = [int64]0
if ($vm.State -ne 'Off') {
  $memoryBytes = [Math]::Max([int64]$vm.MemoryAssigned, [int64]$vm.MemoryStartup)
}
$vhdPaths = @(Get-VMHardDiskDrive -VM $vm | Where-Object { & $isVhd $_ } | ForEach-Object { [string]$_.Path })
$passThroughDisks = @(Get-VMHardDiskDrive -VM $vm | Where-Object { -not (& $isVhd $_) }).Count
[pscustomobject]@{ vhdBytes = $vhdBytes; memoryBytes = $memoryBytes; state = [string]$vm.State; vhdPaths = $vhdPaths; passThroughDisks = $passThroughDisks } | ConvertTo-Json -Compress`

// buildEstimateExportScript selects the VM named exactly vmName (never through
// Get-VM -Name, which takes wildcards) and estimates its export.
func buildEstimateExportScript(vmName string) (string, error) {
	if strings.TrimSpace(vmName) == "" {
		return "", fmt.Errorf("vmName is required")
	}
	var sb strings.Builder
	sb.WriteString("$ErrorActionPreference = 'Stop'\n")
	fmt.Fprintf(&sb, "$name = %s\n", psQuote(vmName))
	sb.WriteString(psEstimateSelectVM)
	sb.WriteString(psEstimateExportBody)
	sb.WriteString("\n")
	return sb.String(), nil
}

// estimateError is an estimate failure that is a fact about the VM, not a
// failure to measure it: its message is written for the customer and it
// wraps the sentinel (ErrVMNotFound, ErrVMAmbiguous, ErrVMNoVirtualDisks)
// callers branch on.
type estimateError struct {
	msg  string
	kind error
}

func (e *estimateError) Error() string { return e.msg }
func (e *estimateError) Unwrap() error { return e.kind }

// exportEstimateJSON is the JSON the estimate script prints.
type exportEstimateJSON struct {
	VHDBytes    int64           `json:"vhdBytes"`
	MemoryBytes int64           `json:"memoryBytes"`
	State       string          `json:"state"`
	VHDPaths    json.RawMessage `json:"vhdPaths"`
	// PassThroughDisks counts current drives that are not virtual hard
	// disk files.
	PassThroughDisks int `json:"passThroughDisks"`
	// VMSelection is set instead of the rest when the VM could not be
	// selected: "not_found" or "ambiguous" (VMCount VMs share the name).
	VMSelection string `json:"vmSelection"`
	VMCount     int    `json:"vmCount"`
}

// parseVHDPaths accepts a JSON array of strings or a single string (how
// ConvertTo-Json may render a one-element array); absent or null is nil.
func parseVHDPaths(raw json.RawMessage) ([]string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, nil
	}
	var paths []string
	if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal(raw, &paths); err != nil {
			return nil, err
		}
		return paths, nil
	}
	var one string
	if err := json.Unmarshal(raw, &one); err != nil {
		return nil, err
	}
	return []string{one}, nil
}

// parseExportEstimate reads the probe's output. runPS returns stdout and
// stderr combined, so a stray warning line can precede the JSON: the LAST
// line that looks like a JSON object is the result.
func parseExportEstimate(out string) (ExportEstimate, error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var est exportEstimateJSON
		if err := json.Unmarshal([]byte(line), &est); err != nil {
			return ExportEstimate{}, fmt.Errorf("parse export size estimate: %w", err)
		}
		switch est.VMSelection {
		case "":
		case "not_found":
			return ExportEstimate{}, &estimateError{kind: ErrVMNotFound,
				msg: "no VM with this name exists on this host (if it was renamed, update the backup to its new name)"}
		case "ambiguous":
			return ExportEstimate{}, &estimateError{kind: ErrVMAmbiguous,
				msg: fmt.Sprintf("%d VMs on this host have this name; give each one a unique name in Hyper-V Manager", est.VMCount)}
		default:
			return ExportEstimate{}, fmt.Errorf("export size estimate reported an unknown VM selection %q", est.VMSelection)
		}
		if est.VHDBytes < 0 || est.MemoryBytes < 0 {
			return ExportEstimate{}, fmt.Errorf("export size estimate is negative: %s", line)
		}
		if est.VHDBytes == 0 {
			// Nothing for an export to copy: a backup of it would hold no
			// disk data, which is worse than no backup. Refused as a fact
			// about the VM, never as a space problem.
			return ExportEstimate{}, &estimateError{kind: ErrVMNoVirtualDisks, msg: noVirtualDisksMessage(est.PassThroughDisks)}
		}
		paths, err := parseVHDPaths(est.VHDPaths)
		if err != nil {
			return ExportEstimate{}, fmt.Errorf("parse export size estimate disk paths: %w", err)
		}
		return ExportEstimate{Bytes: est.VHDBytes + est.MemoryBytes, VHDPaths: paths, PassThroughDisks: est.PassThroughDisks}, nil
	}
	return ExportEstimate{}, fmt.Errorf("export size estimate produced no JSON: %q", strings.TrimSpace(out))
}

// noVirtualDisksMessage says why a VM with no virtual hard disk files cannot
// be backed up by export.
func noVirtualDisksMessage(passThrough int) string {
	const tail = "which a Hyper-V export does not copy, so a backup of it would hold no disk data; back up its data from inside the VM instead"
	switch passThrough {
	case 0:
		return "it has no virtual hard disk files to export, so a backup of it would hold no disk data"
	case 1:
		return "it has no virtual hard disk files to export: its disk is a pass-through disk, " + tail
	default:
		return fmt.Sprintf("it has no virtual hard disk files to export: its %d disks are pass-through disks, ", passThrough) + tail
	}
}
