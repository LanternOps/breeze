//go:build windows

package hyperv

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// validateBackupPath ensures a path is absolute and does not contain traversal sequences.
func validateBackupPath(path string) error {
	cleaned := filepath.Clean(path)
	if strings.Contains(cleaned, "..") {
		return fmt.Errorf("path traversal not allowed: %s", path)
	}
	if !filepath.IsAbs(cleaned) {
		return fmt.Errorf("backup path must be absolute: %s", path)
	}
	return nil
}

// ExportVM performs a full export of a Hyper-V VM.
//
// consistencyType controls how the export handles the VM:
//   - "application" (and any value other than "crash"): a guest-quiesced
//     disk image without memory. A Running VM is exported with
//     -CaptureLiveState CaptureDataConsistentState, which uses a production
//     checkpoint: the guest's backup integration service quiesces it (VSS in
//     Windows, a file-system freeze by hv_vss_daemon in Linux). An Off VM is
//     exported as-is. A Saved or Paused VM is refused, and so is a guest that
//     cannot be quiesced: the backup fails with the reason and never falls
//     back to a saved-state export. A finished export that still holds the
//     VM's memory fails too (checkExportHasNoMemoryState). See
//     planApplicationExport and export_consistency.go (#13218).
//   - "crash": Saves a Running VM before exporting (and restarts it after),
//     ensuring a crash-consistent point. An Off or Saved VM is already
//     consistent and is exported as-is; a Paused VM is saved and left Saved.
//     See planCrashExport.
//
// Cancelling ctx stops the export (the VMMS job too, see exportVMWith); the
// returned error then wraps ctx's cause.
func ExportVM(ctx context.Context, vmName, exportPath, consistencyType string) (*BackupResult, error) {
	start := time.Now()

	if vmName == "" {
		return nil, fmt.Errorf("%w: vmName is required", ErrExportFailed)
	}
	if exportPath == "" {
		return nil, fmt.Errorf("%w: exportPath is required", ErrExportFailed)
	}
	if err := validateBackupPath(exportPath); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrExportFailed, err)
	}

	// Ensure export directory exists.
	if err := os.MkdirAll(exportPath, 0750); err != nil {
		return nil, fmt.Errorf("%w: failed to create export path: %v", ErrExportFailed, err)
	}

	// Resolve the VM by exact name once (refusing ambiguous names) and run
	// every step against that VM's ID.
	slog.Info("hyperv: exporting VM", "vm", vmName, "path", exportPath, "consistency", consistencyType)
	vmID, left, err := exportVMWith(ctx, runPSContext, vmName, exportPath, consistencyType)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrExportFailed, err)
	}
	warnings := left.Warnings()
	for _, w := range warnings {
		slog.Warn("hyperv: " + w)
	}

	vmExportDir := filepath.Join(exportPath, vmName)
	if consistencyType != "crash" {
		// Hyper-V must not have captured memory behind our back: an
		// export with saved state is not application-consistent. The
		// caller removes the staged export on this failure.
		if err := checkExportHasNoMemoryState(vmName, vmExportDir); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrExportFailed, err)
		}
	}

	// Calculate export size.
	sizeBytes, vhdCount := calcDirSize(vmExportDir)

	duration := time.Since(start).Milliseconds()
	slog.Info("hyperv: export completed", "vm", vmName, "sizeBytes", sizeBytes, "durationMs", duration)

	return &BackupResult{
		VMName:          vmName,
		VMID:            vmID,
		BackupType:      "full",
		ConsistencyType: consistencyType,
		ExportPath:      vmExportDir,
		SizeBytes:       sizeBytes,
		VHDCount:        vhdCount,
		DurationMs:      duration,
		Warnings:        warnings,
		LeftBehind:      left,
	}, nil
}

// calcDirSize walks a directory and returns total size and VHD file count.
func calcDirSize(dir string) (int64, int) {
	var totalSize int64
	var vhdCount int

	_ = filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil // skip inaccessible files
		}
		if info.IsDir() {
			return nil
		}
		totalSize += info.Size()
		ext := strings.ToLower(filepath.Ext(path))
		if ext == ".vhd" || ext == ".vhdx" || ext == ".avhd" || ext == ".avhdx" {
			vhdCount++
		}
		return nil
	})

	return totalSize, vhdCount
}
