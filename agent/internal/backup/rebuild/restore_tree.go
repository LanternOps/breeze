package rebuild

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/bmr"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// mountTree mounts every planned partition with a mount point under the
// staging root, shallowest first (/ then /boot then /boot/efi).
func mountTree(ctx context.Context, r *run) error {
	if err := validateMountPoints(r.result.Plan.Partitions); err != nil {
		return err
	}
	parts := make([]PlannedPartition, 0, len(r.result.Plan.Partitions))
	for _, p := range r.result.Plan.Partitions {
		if p.mounted() {
			parts = append(parts, p)
		}
	}
	sort.Slice(parts, func(i, j int) bool {
		di, dj := strings.Count(parts[i].MountPoint, "/"), strings.Count(parts[j].MountPoint, "/")
		if di != dj {
			return di < dj
		}
		return parts[i].MountPoint < parts[j].MountPoint
	})
	if len(parts) == 0 || parts[0].MountPoint != "/" {
		return errors.New("plan has no root mount point")
	}
	for _, p := range parts {
		dir := r.staging
		if p.MountPoint != "/" {
			// The target is created beneath the mounted tree without
			// following a link; mount then names the directory just checked.
			relative := filepath.FromSlash(strings.TrimPrefix(p.MountPoint, "/"))
			if err := securefs.InstallDir(r.staging, relative, 0o755, false, nil, time.Time{}); err != nil {
				return fmt.Errorf("mount point %s: %w", p.MountPoint, err)
			}
			if err := checkMountAncestors(r.staging, relative); err != nil {
				return fmt.Errorf("mount point %s: %w", p.MountPoint, err)
			}
			dir = filepath.Join(r.staging, relative)
		}
		fstype := p.Filesystem
		if fstype == "fat32" {
			fstype = "vfat"
		}
		if err := mountWithBusyRetry(ctx, r.sys, r.sys.PartitionDevice(r.disk, p.Number), dir, fstype); err != nil {
			return err
		}
		if p.MountPoint == "/" {
			r.rootMount = dir
		} else {
			r.treeMounts = append(r.treeMounts, dir)
		}
	}
	return nil
}

// checkMountAncestors refuses a mount target beneath a directory, from the
// staging root down to the target's parent, that is a link or that users
// other than the owner can write to. mount names the target by path, so no
// other user may be able to rename or replace a directory on that path.
func checkMountAncestors(staging, relative string) error {
	tree, err := os.OpenRoot(staging)
	if err != nil {
		return err
	}
	defer func() { _ = tree.Close() }()
	current := "."
	for _, component := range strings.Split(filepath.ToSlash(relative), "/") {
		info, err := tree.Lstat(current)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%s is not a plain directory", current)
		}
		if writableByOthers(info) {
			return fmt.Errorf("directory %s is writable by other users", current)
		}
		current = filepath.Join(current, component)
	}
	return nil
}

// restoreTree mounts the provisioned partitions (if not already mounted by
// a resumed reattach), restores the whole-machine file snapshot into the
// staging root, and layers the offline system-state apply on top.
func restoreTree(ctx context.Context, r *run) error {
	if r.rootMount == "" {
		if err := mountTree(ctx, r); err != nil {
			return err
		}
	}
	// A persistent work root keeps the restore's resume state across engine
	// runs: without it RestoreFromSnapshotContext creates an ephemeral work
	// dir and deletes it on return, so a resumed rebuild re-restores every
	// file instead of skipping the ones already on disk (found live on the
	// W03 boot proof: 104k files restored twice).
	workRoot := restoreWorkRoot(r.opts.StateDir)
	if err := os.MkdirAll(workRoot, 0o700); err != nil {
		return fmt.Errorf("create restore work root: %w", err)
	}
	res, err := restoreSnapshotFiles(ctx, r.opts.Provider, backup.RestoreConfig{
		SnapshotID: r.opts.SnapshotID, TargetPath: r.staging, WorkRoot: workRoot, Integrity: r.opts.Integrity,
		// A whole-machine rebuild restores every entry onto the volume it
		// is rebuilding; that is the point, not an overwrite (#12638).
		AllowOverwriteOriginals: true,
		// A machine that misses a link may not boot: stop and name it.
		EveryLinkRequired: true,
	}, func(phase string, cur, total int64, msg string) {
		r.progress(PhaseRestore, msg, cur, total)
	})
	if err != nil {
		return fmt.Errorf("restore files: %w", err)
	}
	// Record the counts first so an interrupted restore still reports how
	// far it got; the interruption, when there is one, is the phase error.
	recordErr := r.recordRestoreFailures(res)
	if err := restoreInterrupted(ctx, res); err != nil {
		return err
	}
	if recordErr != nil {
		return recordErr
	}
	// Belt-and-braces (#5493): the restored system mounts /proc, /sys,
	// /dev, /run when it boots, and the snapshot may not carry those
	// directories, so create them here for every run, including SkipBoot
	// runs (a SkipBoot run still produces a bootable disk image).
	if err := ensureMountpoints(r.staging); err != nil {
		return fmt.Errorf("ensure mount points: %w", err)
	}
	// System state: apply whatever preflight staged. StateApplied flips
	// only on a nil return from the offline apply; with ExpectSystemState
	// an apply that never ran (nothing staged) is as fatal as one that
	// failed — the run must not reach "completed" without it (#5412).
	staged := false
	if r.stateStaging != "" {
		if entries, _ := os.ReadDir(r.stateStaging); len(entries) > 0 {
			staged = true
			warnings, err := bmr.RestoreSystemStateOffline(ctx, r.staging, r.stateStaging)
			r.warnings = append(r.warnings, warnings...)
			if err != nil {
				return fmt.Errorf("apply system state: %w", err)
			}
			r.result.StateApplied = true
			r.state.StateApplied = true
		}
	}
	if r.opts.ExpectSystemState && !staged {
		return errors.New("apply system state: system state expected but no artifacts were staged by preflight")
	}
	return nil
}

// restoreInterrupted fails the restore phase when the file restore stopped
// early because ctx ended: RestoreFromSnapshotContext then returns its
// partial result with a nil error, and without this check the phase would
// be recorded completed, so a resumed run would skip the files that were
// never restored (#6664). A result the restore itself marked "completed"
// is trusted: it checks ctx before declaring completion, so a ctx that
// ends afterwards (during its staging cleanup) did not cut anything short.
// Shared by restoreTree and winRestoreTree.
func restoreInterrupted(ctx context.Context, res *backup.RestoreResult) error {
	if res != nil && res.Status != "completed" && res.Code == backup.ResultCodeStorageSessionLost {
		// The restore stopped because its storage session ended. It reports
		// the files it never reached as not attempted rather than failed, so
		// recordRestoreFailures sees nothing wrong; the phase must still fail.
		return fmt.Errorf("restore files stopped after %d files: the storage session ended (%d not attempted)",
			res.FilesRestored, res.FilesNotAttempted)
	}
	if ctx.Err() == nil || (res != nil && res.Status == "completed") {
		return nil
	}
	restored := 0
	if res != nil {
		restored = res.FilesRestored
	}
	return fmt.Errorf("restore files interrupted after %d files: %w", restored, context.Cause(ctx))
}

// restoreWorkRoot is where the restore keeps its resume state and manifest
// scratch between engine runs. Removed by Run once the rebuild completes.
func restoreWorkRoot(stateDir string) string { return filepath.Join(stateDir, "work") }

// recordRestoreFailures copies a file restore's counts and warnings into the
// result and, when files failed, records them for validate and in the
// result; without AllowPartialRestore any failure is the phase's error,
// unless all of them are names that clash.
// Shared by the Linux restoreTree and the Windows winRestoreTree.
func (r *run) recordRestoreFailures(res *backup.RestoreResult) error {
	r.result.FilesRestored, r.result.BytesRestored = res.FilesRestored, res.BytesRestored
	onlyClashed := res.FilesFailed > 0 && res.FilesFailed == res.FilesClashed
	if onlyClashed {
		if r.state != nil {
			r.state.Clashed = res.FailedFiles
		}
		// Before the warnings of the files: a progress message carries only
		// the first ones.
		r.leaveOutClashed(res.FailedFiles)
	}
	r.appendRestoreWarnings(res.Warnings)
	if res.FilesFailed == 0 || onlyClashed {
		return nil
	}
	// The internal failedFiles map is never truncated — validate.go
	// (which consumes it) must see every failed source path even
	// though the reported message/sample below is bounded.
	r.failedFiles = make(map[string]bool, len(res.FailedFiles))
	for _, f := range res.FailedFiles {
		r.failedFiles[f] = true
	}

	msg := r.reportFailedFiles()
	if !r.opts.AllowPartialRestore {
		return errors.New(msg)
	}
	return nil
}

// leaveOutClashed goes on without the files that have the same place as
// another one of the backup. The volume cannot hold them, so stopping would
// make this machine impossible to rebuild.
func (r *run) leaveOutClashed(files []string) {
	if len(files) == 0 {
		return
	}
	r.failedFiles = make(map[string]bool, len(files))
	for _, f := range files {
		r.failedFiles[f] = true
	}
	r.reportFailedFiles()
	r.warn("the rebuild goes on without these files: each has the same place on the rebuilt volume as another file of the backup, which is there. Restore them on their own to another folder")
}

// reportFailedFiles puts the number and the first names of r.failedFiles in
// the result, and in a warning, which it returns.
func (r *run) reportFailedFiles() string {
	const maxFailedFilesSample = 50
	sample := make([]string, 0, len(r.failedFiles))
	for f := range r.failedFiles {
		sample = append(sample, f)
	}
	sort.Strings(sample) // deterministic "first N" — map iteration order is not
	r.result.FilesFailed = len(sample)
	if len(sample) > maxFailedFilesSample {
		r.result.FailedFilesSample = sample[:maxFailedFilesSample]
		r.result.FailedFilesOmitted = len(sample) - maxFailedFilesSample
	} else {
		r.result.FailedFilesSample = sample
	}

	msg := fmt.Sprintf("%d file(s) failed to restore (first %d shown): %s", len(sample), len(r.result.FailedFilesSample), strings.Join(r.result.FailedFilesSample, ", "))
	r.warn("%s", msg)
	return msg
}

// restoreSnapshotFiles is backup.RestoreFromSnapshotContext; a var so tests
// can observe the RestoreConfig the engine hands the file restore.
var restoreSnapshotFiles = backup.RestoreFromSnapshotContext

// appendRestoreWarnings appends a file restore's warnings, dropping the
// unattested-snapshot warning when the run already carries it, so a result
// states it once.
func (r *run) appendRestoreWarnings(ws []string) {
	have := false
	for _, w := range r.warnings {
		if w == integrity.UnattestedRestoreWarning {
			have = true
			break
		}
	}
	for _, w := range ws {
		if w == integrity.UnattestedRestoreWarning {
			if have {
				continue
			}
			have = true
		}
		r.warnings = append(r.warnings, w)
	}
}
