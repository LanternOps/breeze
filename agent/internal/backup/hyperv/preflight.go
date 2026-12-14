//go:build windows

package hyperv

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// estimateExportTimeout bounds the estimate probe: it reads every virtual disk
// header in the VM's chain, which is quick, but must never hang a backup.
const estimateExportTimeout = 2 * time.Minute

// EstimateExport estimates how many bytes Export-VM will write for the VM
// named exactly vmName: the on-disk size of every virtual disk file it copies
// plus the VM's memory when it is not Off (a running or saved VM's export
// carries its saved state). Export-VM copies VHD/VHDX files as they are, so a
// dynamic disk costs its file size, not its maximum size.
//
// It is an estimate for a free-space preflight (#5460), not an exact figure:
// the small configuration files are left to the caller's headroom.
func EstimateExport(ctx context.Context, vmName string) (ExportEstimate, error) {
	script, err := buildEstimateExportScript(vmName)
	if err != nil {
		return ExportEstimate{}, err
	}
	out, err := runPSContext(ctx, script, estimateExportTimeout)
	if err != nil {
		return ExportEstimate{}, fmt.Errorf("estimate export size of VM %q: %w", vmName, err)
	}
	return parseExportEstimate(out)
}

// DefaultVirtualMachinePath returns the host's default virtual machine
// directory. A restore without an explicit root creates its folder there
// (psCreateRestoreDir), and Import-VM -Copy -VhdDestinationPath writes the
// copied disks under that folder: it is the volume a restore's import
// actually writes to.
func DefaultVirtualMachinePath() (string, error) {
	out, err := runPS(`(Get-VMHost -ErrorAction Stop).VirtualMachinePath`)
	if err != nil {
		return "", fmt.Errorf("read Hyper-V host virtual machine path: %w", err)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	p := strings.TrimSpace(lines[len(lines)-1])
	if p == "" {
		return "", fmt.Errorf("Hyper-V host reports no virtual machine path")
	}
	return p, nil
}

// DefaultVirtualHardDiskPath returns the host's default virtual hard disk
// directory — where Import-VM -Copy writes the VHDs when no destination is
// given.
func DefaultVirtualHardDiskPath() (string, error) {
	out, err := runPS(`(Get-VMHost -ErrorAction Stop).VirtualHardDiskPath`)
	if err != nil {
		return "", fmt.Errorf("read Hyper-V host virtual hard disk path: %w", err)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	p := strings.TrimSpace(lines[len(lines)-1])
	if p == "" {
		return "", fmt.Errorf("Hyper-V host reports no virtual hard disk path")
	}
	return p, nil
}
