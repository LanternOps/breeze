// win_restore_tree.go — the Windows engine's restore phase (Part 0 §2 row
// 3) and its mount-tree helper.
package rebuild

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/layout"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// winMountTree mounts root and Recovery at folder mount points under the
// staging root (Global Constraint "No PowerShell, no diskpart … Mounts") for
// Part C's external tools, records the root volume path the restore and
// validate go through (Ruling B1), remembers the ESP's volume for the
// boot and validate phases, and warns about every data partition left empty.
func (r *run) winMountTree(_ context.Context) error {
	root := filepath.Join(r.staging, "root")
	mounted := false
	for number, guidPath := range r.volumes {
		pp := r.plannedPartition(number)
		if pp == nil {
			continue
		}
		switch pp.Role {
		case layout.RoleRoot:
			if err := r.opts.WinSystem.MountVolume(guidPath, root); err != nil {
				return err
			}
			r.rootDir, r.rootVolume = root, guidPath
			mounted = true
		case layout.RoleRecovery:
			dir := filepath.Join(r.staging, "recovery")
			if err := r.opts.WinSystem.MountVolume(guidPath, dir); err != nil {
				return err
			}
			r.recoveryDir = dir
		case layout.RoleEFI:
			r.espVolume = guidPath
		}
	}
	// A data partition on the system disk is recreated and formatted but
	// never restored into (multi-volume snapshots are refused in
	// preflight, so its files were not in the snapshot) — say so, once per
	// partition (final-review ruling, Imp 3). winMountTree runs once per
	// process, from the restore phase or a resume's winReattach.
	if r.result.Plan != nil {
		for _, pp := range r.result.Plan.Partitions {
			if pp.Role != layout.RoleData {
				continue
			}
			label := pp.Label
			if label == "" {
				label = "no label"
			}
			r.warn("data partition %d (%s) was recreated empty; its contents were not restored", pp.Number, label)
		}
	}
	if !mounted {
		return errors.New("plan has no root (C:) volume to mount")
	}
	return nil
}

func (r *run) plannedPartition(number int) *PlannedPartition {
	if r.result.Plan == nil {
		return nil
	}
	for i := range r.result.Plan.Partitions {
		if r.result.Plan.Partitions[i].Number == number {
			return &r.result.Plan.Partitions[i]
		}
	}
	return nil
}

// winRestoreTree mounts the provisioned partitions (unless a resumed
// winReattach already did), restores the whole-machine file snapshot into
// the root VOLUME path r.rootVolume — not the r.rootDir folder mount point,
// which securefs would refuse as a reparse point (Ruling B1) — then runs
// the offline system-state step (applyWindowsSystemState,
// win_system_state.go), which alone decides Result.StateApplied.
func winRestoreTree(ctx context.Context, r *run) error {
	if r.rootDir == "" {
		if err := r.winMountTree(ctx); err != nil {
			return err
		}
	}
	workRoot, err := winRestoreWorkRoot(r)
	if err != nil {
		return fmt.Errorf("create restore work root: %w", err)
	}
	res, err := restoreSnapshotFiles(ctx, r.opts.Provider, backup.RestoreConfig{
		SnapshotID: r.opts.SnapshotID, TargetPath: r.rootVolume, WorkRoot: workRoot, Integrity: r.opts.Integrity,
		// The restored tree becomes the machine the recorded principals
		// belong to; the recovery environment running this recognises none
		// of them.
		SecurityDescriptorsAsCaptured: true,
		// Junctions (#7325) must resolve on the rebuilt machine, whose
		// root is C: again once it boots, not on the recovery-time volume
		// path the restore writes through.
		JunctionTargetsAsCaptured: true,
		// The rebuilt root volume may be the recovery environment's C:, so
		// it can be the original location by any measure: restoring onto
		// it is the point of a rebuild, never an overwrite (#12638).
		AllowOverwriteOriginals: true,
		// A machine that misses a link may not boot: stop and name it.
		EveryLinkRequired: true,
	}, func(_ string, cur, total int64, msg string) {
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
	return applyWindowsSystemState(ctx, r)
}

// winRestoreWorkDir is the default restore work directory on the root volume.
const winRestoreWorkDir = "$breeze-rebuild-work"

// winRestoreWorkRoot returns the restore's scratch directory. An operator
// work root is created as given; the default one lives on the rebuilt root
// volume (disk: targets under WinPE, whose X: RAM drive is too small for
// restore scratch; winValidate removes it before release) and is created
// beneath the volume without following a link, so a resumed run cannot
// place restore scratch outside the volume.
func winRestoreWorkRoot(r *run) (string, error) {
	if r.opts.WorkRoot != "" {
		return r.opts.WorkRoot, os.MkdirAll(r.opts.WorkRoot, 0o700)
	}
	if r.rootVolume == "" {
		return "", errors.New("no root volume recorded for this run")
	}
	if err := securefs.InstallDir(r.rootVolume, winRestoreWorkDir, 0o700, true, nil, time.Time{}); err != nil {
		return "", err
	}
	return filepath.Join(r.rootVolume, winRestoreWorkDir), nil
}
