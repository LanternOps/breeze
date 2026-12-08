package hyperv

// The export method's consistency (#13218). "application" asks Hyper-V for a
// data-consistent export: Export-VM -CaptureLiveState
// CaptureDataConsistentState, which Microsoft's Export-VM reference
// describes as "Use Production Checkpoint technology": the guest is quiesced
// through its backup integration service (VSS in a Windows guest,
// hv_vss_daemon's file-system freeze in a Linux guest) and no memory is
// captured. Without the argument a running VM's export takes
// CaptureSavedState, its memory: the #13125 spike found a 646 MB .VMRS in such
// an export and the restored VM came back Saved.
//
// When Hyper-V cannot take a data-consistent export the backup fails and
// says why; it never falls back to a saved-state export. A memory file found
// in the finished export fails it as well (checkExportHasNoMemoryState).

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// exportConsistencyToken starts every message this file writes, so the
// server's failure classifier (packages/shared backupFailureCategory.ts) files
// them under configuration.
const exportConsistencyToken = "hyperv_export_consistency"

// liveStateDataConsistent is Export-VM's -CaptureLiveState value for a
// production-checkpoint-based export.
const liveStateDataConsistent = "CaptureDataConsistentState"

var (
	// ErrDataConsistentExportRefused: Hyper-V could not quiesce the guest
	// for a data-consistent export.
	ErrDataConsistentExportRefused = errors.New("hyperv: data-consistent export refused")
	// ErrCaptureLiveStateUnsupported: the host's Hyper-V module has no
	// -CaptureLiveState (before Windows Server 2016).
	ErrCaptureLiveStateUnsupported = errors.New("hyperv: Export-VM -CaptureLiveState not supported")
	// ErrExportHasMemoryState: an application-consistent export contains
	// the VM's saved memory.
	ErrExportHasMemoryState = errors.New("hyperv: application-consistent export contains saved memory")
)

// exportGuestFix is how to make a guest accept a data-consistent export.
// Wording shared with the checkpoint method (exec_hyperv_checkpoint.go).
const exportGuestFix = "Check that the Hyper-V Volume Shadow Copy Requestor integration service (Backup) is enabled for the VM and running in the guest; " +
	"in a Linux guest, install and start hv_vss_daemon (on Ubuntu, the linux-cloud-tools package for the running kernel)."

const exportCrashAlternative = "Or choose crash-consistent for this VM's backups."

// planApplicationExport maps a VM's power state (a
// Microsoft.HyperV.PowerShell.VMState name) to the -CaptureLiveState value of
// an application-consistent export: data-consistent for a Running VM, none
// for an Off VM (there is no live state; its disks are consistent as they
// are). A Saved or Paused VM is refused: a Saved VM's export carries the
// memory it was saved with, and Hyper-V cannot quiesce a Paused guest.
// Every other state is transitional or critical and is refused.
func planApplicationExport(vmName, state string) (string, error) {
	switch state {
	case "Running":
		return liveStateDataConsistent, nil
	case "Off":
		return "", nil
	case "Saved":
		return "", fmt.Errorf("%s: VM %q is Saved, so its export would hold the memory it was saved with rather than a guest-quiesced disk image; an application-consistent backup needs it Running or Off. Start or shut down the VM, then retry. %s",
			exportConsistencyToken, vmName, exportCrashAlternative)
	case "Paused":
		return "", fmt.Errorf("%s: VM %q is Paused, and Hyper-V cannot quiesce a paused guest for an application-consistent backup; it needs the VM Running or Off. Resume or shut down the VM, then retry. %s",
			exportConsistencyToken, vmName, exportCrashAlternative)
	default:
		return "", fmt.Errorf("cannot take an application-consistent backup of VM %q in state %q; retry when it is Running or Off", vmName, state)
	}
}

// buildExportCommand is the Export-VM step for the VM selected by sel.
// liveState "" passes no -CaptureLiveState (a VM that is not running);
// otherwise it is passed explicitly.
func buildExportCommand(sel, exportPath, liveState string) string {
	cmd := sel + " | Export-VM -Path " + psQuote(exportPath)
	if liveState != "" {
		cmd += " -CaptureLiveState " + liveState
	}
	return cmd
}

// mapDataConsistentExportError words a failed data-consistent export whose
// cause is known: Hyper-V's production checkpoint refusal ("Production
// checkpoints cannot be created for '<vm>'", VMMS events 18016/18012, as
// recorded for a ProductionOnly checkpoint in the #13125 spike) and a Hyper-V
// module without -CaptureLiveState (PowerShell's "A parameter cannot be found
// that matches parameter name 'CaptureLiveState'"). The original error stays
// wrapped. Any other error is returned unchanged.
func mapDataConsistentExportError(vmName string, err error) error {
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "production checkpoint"):
		return fmt.Errorf("%s: Hyper-V could not take an application-consistent export of VM %q because the guest could not be quiesced for a production checkpoint; no backup was taken. %s %s (%w: %w)",
			exportConsistencyToken, vmName, exportGuestFix, exportCrashAlternative, ErrDataConsistentExportRefused, err)
	case strings.Contains(msg, "capturelivestate") && strings.Contains(msg, "parameter"):
		return fmt.Errorf("%s: this host's Hyper-V cannot take an application-consistent export of VM %q (Export-VM -CaptureLiveState needs Windows Server 2016, Windows 10 or later); no backup was taken. %s (%w: %w)",
			exportConsistencyToken, vmName, exportCrashAlternative, ErrCaptureLiveStateUnsupported, err)
	default:
		return err
	}
}

// memoryStateMinBytes separates a .VMRS that holds a VM's memory from one
// that holds only runtime state. Measured in the #13125 spike: memory-less
// files of production checkpoints were 45 to 82 KB; saved-memory files of
// 1 GB and 3 GB guests were 345 to 815 MB. The bound sits far from both;
// Hyper-V's minimum guest memory is 32 MB.
const memoryStateMinBytes = 8 << 20

// checkExportHasNoMemoryState fails when the export of VM vmName in
// vmExportDir holds the VM's saved memory: a .VMRS (configuration version 6
// and later) or a .BIN (earlier versions) of at least memoryStateMinBytes, or
// any .VSV (earlier versions' saved-state file). Only the "Virtual Machines"
// folder is read: the VM's existing checkpoints under "Snapshots" carry their
// own memory and are not this export's state. A folder that cannot be read
// fails too, since the export cannot be confirmed.
func checkExportHasNoMemoryState(vmName, vmExportDir string) error {
	root := filepath.Join(vmExportDir, "Virtual Machines")
	var found []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(path))
		if ext != ".vmrs" && ext != ".bin" && ext != ".vsv" {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if ext == ".vsv" || info.Size() >= memoryStateMinBytes {
			rel, relErr := filepath.Rel(vmExportDir, path)
			if relErr != nil {
				rel = path
			}
			found = append(found, fmt.Sprintf("%s (%d bytes)", rel, info.Size()))
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && !dirExists(root) {
			return fmt.Errorf("%s: the export of VM %q has no Virtual Machines folder, so it could not be confirmed free of saved memory; it is not kept as an application-consistent backup", exportConsistencyToken, vmName)
		}
		return fmt.Errorf("%s: the export of VM %q could not be checked for saved memory, so it is not kept as an application-consistent backup: %w", exportConsistencyToken, vmName, err)
	}
	if len(found) > 0 {
		return fmt.Errorf("%s: the export of VM %q holds the VM's saved memory (%s): Hyper-V captured its state instead of a guest-quiesced image, so it is not kept as an application-consistent backup. %s %s (%w)",
			exportConsistencyToken, vmName, strings.Join(found, ", "), exportGuestFix, exportCrashAlternative, ErrExportHasMemoryState)
	}
	return nil
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}
