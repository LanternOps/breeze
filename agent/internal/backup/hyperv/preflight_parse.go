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
}

// psEstimateExportBody sums, for the VM already selected into $vm, the file
// size of every virtual disk Export-VM copies — the current disks, every
// checkpoint's disks, and each differencing disk's parent chain — and prints
// the result as one JSON line.
const psEstimateExportBody = `$queue = New-Object System.Collections.Queue
Get-VMHardDiskDrive -VM $vm | Where-Object { $_.Path } | ForEach-Object { $queue.Enqueue($_.Path) }
Get-VMSnapshot -VM $vm | ForEach-Object { Get-VMHardDiskDrive -VMSnapshot $_ } | Where-Object { $_.Path } | ForEach-Object { $queue.Enqueue($_.Path) }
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
$vhdPaths = @(Get-VMHardDiskDrive -VM $vm | Where-Object { $_.Path } | ForEach-Object { [string]$_.Path })
[pscustomobject]@{ vhdBytes = $vhdBytes; memoryBytes = $memoryBytes; state = [string]$vm.State; vhdPaths = $vhdPaths } | ConvertTo-Json -Compress`

// buildEstimateExportScript selects the VM named exactly vmName (never through
// Get-VM -Name, which takes wildcards) and estimates its export.
func buildEstimateExportScript(vmName string) (string, error) {
	return buildSelectVMByNameScript(vmName, psEstimateExportBody)
}

// exportEstimateJSON is the JSON the estimate script prints.
type exportEstimateJSON struct {
	VHDBytes    int64           `json:"vhdBytes"`
	MemoryBytes int64           `json:"memoryBytes"`
	State       string          `json:"state"`
	VHDPaths    json.RawMessage `json:"vhdPaths"`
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
		if est.VHDBytes < 0 || est.MemoryBytes < 0 {
			return ExportEstimate{}, fmt.Errorf("export size estimate is negative: %s", line)
		}
		if est.VHDBytes == 0 {
			// Every exportable VM has at least one virtual disk file; zero means
			// the probe saw nothing (pass-through disks only, or a query that
			// silently matched no drives) — not a basis for a space verdict.
			return ExportEstimate{}, fmt.Errorf("export size estimate found no virtual disk files")
		}
		paths, err := parseVHDPaths(est.VHDPaths)
		if err != nil {
			return ExportEstimate{}, fmt.Errorf("parse export size estimate disk paths: %w", err)
		}
		return ExportEstimate{Bytes: est.VHDBytes + est.MemoryBytes, VHDPaths: paths}, nil
	}
	return ExportEstimate{}, fmt.Errorf("export size estimate produced no JSON: %q", strings.TrimSpace(out))
}
