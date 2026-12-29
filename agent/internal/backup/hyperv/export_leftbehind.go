package hyperv

import (
	"fmt"
	"strings"
)

// ExportLeftBehind is what an export left on the host that the customer has
// to act on: a VM the backup saved and could not start again, a Paused VM it
// left Saved, or a VMMS export job it could not stop. exportVMWith wraps it
// into a failed export's error (find it with errors.As) and ExportVM puts it
// on a successful export's BackupResult, so a caller that reports a stop in
// its own words can still pass it on.
type ExportLeftBehind struct {
	VMName string
	// JobStopErr: stopping the VMMS export job of a cancelled export failed;
	// the job may still be running.
	JobStopErr error
	// JobNotFound: the job stop found no live export job of the VM, so it
	// could not confirm the export stopped (it may have ended on its own).
	JobNotFound bool
	// RestartErr: the VM was Running, this backup saved it, and Start-VM
	// failed; the VM is still Saved.
	RestartErr error
	// PausedLeftSaved: the VM was Paused and was saved for a crash-consistent
	// export; it stays Saved until someone starts it.
	PausedLeftSaved bool
	// afterFailedExport words RestartErr for an export that failed.
	afterFailedExport bool
}

// any reports whether there is anything to report. Safe on nil.
func (l *ExportLeftBehind) any() bool {
	return l != nil && (l.JobStopErr != nil || l.JobNotFound || l.RestartErr != nil || l.PausedLeftSaved)
}

// Error is the technical detail, appended to a failed export's own error.
func (l *ExportLeftBehind) Error() string {
	var parts []string
	if l.JobStopErr != nil {
		parts = append(parts, fmt.Sprintf("additionally failed to stop the Hyper-V export job of VM %q: %v", l.VMName, l.JobStopErr))
	}
	if l.JobNotFound {
		parts = append(parts, fmt.Sprintf("no live Hyper-V export job of VM %q was found to stop; it may have ended on its own", l.VMName))
	}
	if l.RestartErr != nil {
		after := "after export"
		if l.afterFailedExport {
			after = "after the failed export"
		}
		parts = append(parts, fmt.Sprintf("additionally failed to restart VM %q %s: %v", l.VMName, after, l.RestartErr))
	}
	if l.PausedLeftSaved {
		parts = append(parts, pausedLeftSavedWarning(l.VMName))
	}
	return strings.Join(parts, "; ")
}

// Warnings are the lines a successful export reports. Safe on nil.
func (l *ExportLeftBehind) Warnings() []string {
	if !l.any() {
		return nil
	}
	var out []string
	if l.RestartErr != nil {
		out = append(out, fmt.Sprintf("failed to restart VM %q after export: %s", l.VMName, l.RestartErr.Error()))
	}
	if l.PausedLeftSaved {
		out = append(out, pausedLeftSavedWarning(l.VMName))
	}
	return out
}

// Notice says in plain words what was left behind and what to do about it,
// without the raw PowerShell error (which the caller logs). Empty when
// nothing was. Safe on nil.
func (l *ExportLeftBehind) Notice() string {
	if !l.any() {
		return ""
	}
	var parts []string
	if l.RestartErr != nil {
		parts = append(parts, fmt.Sprintf("VM %q was saved for this backup and could not be started again, so it is still in the Saved state: start it in Hyper-V Manager.", l.VMName))
	}
	if l.PausedLeftSaved {
		parts = append(parts, fmt.Sprintf("VM %q was Paused and has been left in the Saved state: start it in Hyper-V Manager when it should run again.", l.VMName))
	}
	if l.JobStopErr != nil {
		parts = append(parts, fmt.Sprintf("The Hyper-V export job of VM %q could not be stopped and may still be running: if Hyper-V Manager still shows the VM exporting, cancel the export there.", l.VMName))
	}
	if l.JobNotFound {
		parts = append(parts, fmt.Sprintf("The Hyper-V export job of VM %q could not be confirmed stopped: no running export job was found, so it may have ended on its own. If Hyper-V Manager still shows the VM exporting, cancel the export there.", l.VMName))
	}
	return strings.Join(parts, " ")
}

func pausedLeftSavedWarning(vmName string) string {
	return fmt.Sprintf("VM %q was Paused; it was saved for the crash-consistent export and left in the Saved state (Start-VM resumes it)", vmName)
}
