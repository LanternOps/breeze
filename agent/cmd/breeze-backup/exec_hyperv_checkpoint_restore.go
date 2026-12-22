package main

// Restore of a hyperv_checkpoint snapshot (#13125 W06). The manifest is
// validated canonically (hyperv.CheckpointManifest.Validate) before any of
// its paths reaches the filesystem or PowerShell.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// hypervExportKind is the backupKind of an Export-VM snapshot. Its manifests
// predate the field and carry none.
const hypervExportKind = "hyperv_export"

// hypervManifestKind reads a Hyper-V snapshot manifest's kind: the
// checkpoint kind when backupKind says so, the export kind when it is absent
// (or says export). A kind or checkpoint schema this agent does not know was
// written by a newer agent.
func hypervManifestKind(data []byte) (string, error) {
	var head struct {
		BackupKind              string `json:"backupKind"`
		CheckpointSchemaVersion int    `json:"checkpointSchemaVersion"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		return "", fmt.Errorf("the snapshot manifest is not valid JSON: %w", err)
	}
	newer := func() error {
		return fmt.Errorf("this snapshot was written by a newer Breeze agent (backupKind %q, schema %d); update the agent on this device",
			head.BackupKind, head.CheckpointSchemaVersion)
	}
	switch head.BackupKind {
	case "", hypervExportKind:
		return hypervExportKind, nil
	case hyperv.BackupKindCheckpoint:
		if head.CheckpointSchemaVersion > hyperv.CheckpointSchemaVersion {
			return "", newer()
		}
		return hyperv.BackupKindCheckpoint, nil
	default:
		return "", newer()
	}
}

// checkpointManifestRefusal is the failure for a checkpoint manifest that
// does not validate; every violation is listed on one line.
func checkpointManifestRefusal(err error) string {
	msg := strings.Join(strings.Split(strings.TrimSpace(err.Error()), "\n"), "; ")
	return fmt.Sprintf("Hyper-V restore: the snapshot manifest is not valid: %s; nothing was restored", msg)
}

// checkpointNotRestorable returns why a valid checkpoint manifest describes a
// snapshot this agent cannot rebuild, or "". Both rules come from the W06 lab
// (Step 0) and read only the manifest, so they refuse before any download:
//   - consistencyType crash: Compare-VM refuses a Standard checkpoint's
//     configuration whose saved-state file (.VMRS) was not uploaded.
//   - a checkpoint disk file (.avhdx/.avhd) anywhere in the graph: the VM had
//     its own checkpoints, and the backed-up configuration names a parent
//     checkpoint that an import can only drop through undocumented
//     behaviour. Current backups refuse such VMs; this catches snapshots
//     written before that refusal.
func checkpointNotRestorable(m *hyperv.CheckpointManifest) string {
	if m.ConsistencyType == "crash" {
		return fmt.Sprintf("Hyper-V restore: snapshot %s is crash-consistent (a Standard checkpoint taken without the VM's memory), and this agent cannot restore crash-consistent checkpoint snapshots; nothing was restored. Restore an application-consistent or export-method backup of this VM.", m.ID)
	}
	for _, d := range m.Disks {
		if name := path.Base(d.RestorePath); hyperv.IsCheckpointDiskName(name) {
			return fmt.Sprintf("Hyper-V restore: snapshot %s was taken of a VM that had its own checkpoints (disk file %q), and this agent cannot restore such snapshots; nothing was restored. Restore an export-method backup of this VM.", m.ID, name)
		}
	}
	return ""
}

// checkpointRestoreVTPMWarning is added to the result of a vTPM VM's restore
// (overview decision 5).
const checkpointRestoreVTPMWarning = "This VM has a virtual TPM. It starts on the Hyper-V host that took the backup; on another host it starts only if that host trusts the source host's guardian key. Restoring vTPM VMs to another host is not yet certified."

// checkpointRestoreStateRefusalFormat refuses a checkpoint restore whose
// journal could not be kept safely (folder, then reason).
const checkpointRestoreStateRefusalFormat = "Hyper-V restore: the agent's Hyper-V checkpoint state folder %s is not private to SYSTEM and Administrators (%s), so checkpoint restores are refused until it is; nothing was restored. Remove the folder (it holds only checkpoint backup and restore state) or restrict it to SYSTEM and Administrators."

// execHypervCheckpointRestore restores a hyperv_checkpoint snapshot: validate
// → plan → choose staging (split preflight) → lock and journal the folders →
// create the destination → download and verify every file under the space
// guard → import → verify every chain → remove staging → drop the journal
// entry. Until the chains verify (or the imported VM is removed) the journal
// pins both folders, so no cleaner deletes a file a registered VM uses.
func execHypervCheckpointRestore(ctx context.Context, p hypervRestoreParams, m *hyperv.CheckpointManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, warnings []string) backupipc.BackupCommandResult {
	if err := m.Validate(p.SnapshotID); err != nil {
		return fail(checkpointManifestRefusal(err))
	}
	if msg := checkpointNotRestorable(m); msg != "" {
		return fail(msg)
	}
	if err := checkCheckpointState(); err != nil {
		return fail(fmt.Sprintf(checkpointRestoreStateRefusalFormat, hypervCheckpointStateDir(), checkpointStateReason(err)))
	}
	root, err := hypervImportTargetDir()
	if err != nil {
		return fail(fmt.Sprintf("Hyper-V restore: cannot read the Hyper-V host virtual machine path: %v; nothing was restored", err))
	}
	vmName := hypervRestoreVMName(p.VMName, m.VMName, time.Now())
	dirName, err := hyperv.NewRestoreDirName(vmName)
	if err != nil {
		return fail("Hyper-V restore: " + err.Error() + "; nothing was restored")
	}
	// The sizes depend only on the manifest; this plan is used for them alone.
	sizing, err := planCheckpointRestore(m, root, dirName, root, vmName)
	if err != nil {
		return fail("Hyper-V restore: " + err.Error() + "; nothing was restored")
	}
	staging, err := resolveCheckpointRestoreStaging(p.StagingDir, mgr, m.ID, root, sizing.StagingBytes(), sizing.DestBytes())
	if err != nil {
		return fail(err.Error())
	}
	restoreDir, err := os.MkdirTemp(filepath.Clean(staging.Base), restoreStagingPrefix+"*")
	if err != nil {
		return fail("failed to create Hyper-V restore staging dir: " + err.Error())
	}
	r := &checkpointRestoreRun{snapshotID: m.ID, vmName: vmName, restoreDir: restoreDir}
	plan, err := planCheckpointRestore(m, root, dirName, restoreDir, vmName)
	if err != nil {
		_ = removeRestoreFolder(restoreDir)
		return fail("Hyper-V restore: " + err.Error() + "; nothing was restored")
	}
	r.plan = plan
	release, err := acquireRestoreLock(plan.Dest)
	if err != nil {
		_ = removeRestoreFolder(restoreDir)
		return fail(fmt.Sprintf("Hyper-V restore: cannot lock the restore: %v; nothing was restored", err))
	}
	defer release()
	r.entry = restoreJournalEntry{
		SnapshotID: m.ID, Dest: plan.Dest, Staging: restoreDir, VMName: vmName,
		State: restoreStatePrepared, StartedAt: time.Now().UTC(), Import: plan.Import,
	}
	if err := restoreJournalPut(r.entry); err != nil {
		_ = removeRestoreFolder(restoreDir)
		return fail(fmt.Sprintf("Hyper-V restore: cannot record the restore in the restore journal: %v; nothing was restored", err))
	}
	r.stopHeartbeat = startHypervStagingHeartbeat(restoreDir, hypervStagingHeartbeatInterval)
	if err := createCheckpointRestoreFolders(plan, &r.destCreated); err != nil {
		return r.abandon(fmt.Sprintf("Hyper-V restore: cannot create the restore folders: %v; nothing was restored", err))
	}

	operation := checkpointRestoreOperation(m.ID)
	guardCtx, stopGuard := watchVolumesSpace(ctx, checkpointRestoreGuardTargets(operation, restoreDir, plan.Dest,
		plan.StagingBytes(), plan.DestBytes(), staging.Source.remedy().space))
	files := append(append(append([]hyperv.CheckpointFile(nil), plan.Ancestors...), plan.Leaves...), plan.Config...)
	fileWarnings, err := downloadCheckpointFiles(guardCtx, provider, files, plan.Target, expect)
	stopGuard()
	// A stop that lands after the last file still keeps the import from
	// starting.
	if res, ok := hypervStoppedResult(ctx, guardCtx,
		fmt.Sprintf("backup stopped: the Hyper-V restore of snapshot %q was cancelled; the partial download was removed", m.ID)); ok {
		if err != nil {
			slog.Warn("hyperv: checkpoint restore stopped", "snapshotId", m.ID, "error", err.Error())
		}
		return r.abandon(res.Stderr)
	}
	if err != nil {
		return r.abandon("failed to restore Hyper-V snapshot files: " + err.Error() + "; nothing was restored")
	}

	// The import, the verification and any removal change the host and run
	// to their end once started; a stop no longer interrupts them.
	ictx := context.WithoutCancel(ctx)
	vmID, err := importCheckpointTree(ictx, plan.Import)
	if err != nil {
		return r.importFailed(ictx, err)
	}
	r.entry.State, r.entry.VMID = restoreStateImported, vmID
	_ = r.journal() // the prepared entry on disk already pins both folders
	result, err := finishCheckpointImport(ictx, vmID, plan.Import)
	if err != nil {
		return r.removeAfterFailure(ictx, vmID, "Hyper-V restore: the imported VM failed verification: "+err.Error())
	}
	r.entry.State = restoreStateVerified
	r.stopHeartbeat()
	var cleanupWarnings []string
	if err := r.journal(); err != nil {
		// The journal still says imported, which pins staging: keep it, so
		// no cleaner acts on a state the journal does not show.
		cleanupWarnings = append(cleanupWarnings, fmt.Sprintf("The restored VM is verified, but the agent could not record that in its restore journal; the staging folder %s is kept until its backup component next starts.", restoreDir))
	} else if err := removeRestoreFolder(restoreDir); err != nil {
		slog.Warn("hyperv: restore staging not removed; the start-up sweep removes it", "dir", restoreDir, "error", err.Error())
		cleanupWarnings = append(cleanupWarnings, fmt.Sprintf("The staging folder %s could not be removed yet; the agent removes it when its backup component next starts.", restoreDir))
	} else if err := restoreJournalRemove(plan.Dest); err != nil {
		slog.Warn("hyperv: restore journal entry not dropped", "dest", plan.Dest, "error", err.Error())
	}

	extra := append(append([]string(nil), staging.Warnings...), withUnattestedWarning(append(warnings, fileWarnings...), expect)...)
	extra = append(extra, cleanupWarnings...)
	if m.VTPM {
		extra = append(extra, checkpointRestoreVTPMWarning)
	}
	result.Warnings = append(extra, result.Warnings...)
	return marshalResult(result, nil)
}

// checkpointRestoreRun is the state the failure paths of one checkpoint
// restore share.
type checkpointRestoreRun struct {
	snapshotID, vmName, restoreDir string
	plan                           checkpointRestorePlan
	entry                          restoreJournalEntry
	destCreated                    bool
	stopHeartbeat                  func()
}

// journal records r.entry. A failure is logged and returned; the entry
// already on disk still pins both folders.
func (r *checkpointRestoreRun) journal() error {
	err := restoreJournalPut(r.entry)
	if err != nil {
		slog.Warn("hyperv: restore journal not updated", "dest", r.entry.Dest, "state", r.entry.State, "error", err.Error())
	}
	return err
}

func (r *checkpointRestoreRun) stopBeat() {
	if r.stopHeartbeat != nil {
		r.stopHeartbeat()
	}
}

// abandon fails a restore that registered no VM: it removes the destination
// (only when this run created it) and staging, then drops the journal entry.
// A folder that cannot be removed stays pinned, and recovery removes it at
// the next start.
func (r *checkpointRestoreRun) abandon(msg string) backupipc.BackupCommandResult {
	r.stopBeat()
	var left []string
	if r.destCreated {
		if err := removeRestoreFolder(r.plan.Dest); err != nil {
			slog.Warn("hyperv: restore folder not removed", "dir", r.plan.Dest, "error", err.Error())
			left = append(left, r.plan.Dest)
		}
	}
	if err := removeRestoreFolder(r.restoreDir); err != nil {
		slog.Warn("hyperv: restore staging not removed", "dir", r.restoreDir, "error", err.Error())
		left = append(left, r.restoreDir)
	}
	// An entry is never left naming a destination this run did not create.
	if len(left) == 0 || !r.destCreated {
		if err := restoreJournalRemove(r.plan.Dest); err != nil {
			slog.Warn("hyperv: restore journal entry not dropped", "dest", r.plan.Dest, "error", err.Error())
		}
	}
	if len(left) > 0 {
		msg += fmt.Sprintf(" (%s could not be removed yet; the agent removes it when its backup component next starts.)", strings.Join(left, " and "))
	}
	return fail(msg)
}

// importFailed handles a failed import script. Import-VM may have
// registered the VM before the failure (a timeout, unreadable output), so the
// destination is searched: no VM → abandon; VMs → remove them; unknown →
// pin both folders.
func (r *checkpointRestoreRun) importFailed(ctx context.Context, importErr error) backupipc.BackupCommandResult {
	cause := "Hyper-V restore: importing the VM failed: " + importErr.Error()
	ids, err := findVMsUnder(ctx, r.plan.Dest)
	if err != nil {
		return r.pin(fmt.Sprintf("%s; the agent could not check whether a VM was registered in %s (%v), so %s and %s are kept. Remove any VM using files in %s in Hyper-V Manager; the agent then removes both folders when its backup component next starts.",
			cause, r.plan.Dest, err, r.plan.Dest, r.restoreDir, r.plan.Dest))
	}
	if len(ids) == 0 {
		return r.abandon(cause + "; nothing was restored")
	}
	return r.removeVMs(ctx, ids, cause)
}

// removeAfterFailure removes the imported VM vmID after a failed
// verification. Removed with its folder: staging is removed and the entry
// dropped. Otherwise the entry is pinned and both folders kept.
func (r *checkpointRestoreRun) removeAfterFailure(ctx context.Context, vmID, cause string) backupipc.BackupCommandResult {
	return r.removeVMs(ctx, []string{vmID}, cause)
}

// removeVMs removes every VM in ids (with the destination once no VM uses
// it) and only then judges staging: every VM gone and the folder gone →
// abandon; every VM gone, folder kept → staging removed, entry pinned for the
// folder; any VM whose removal was not confirmed → entry pinned, both
// folders kept.
func (r *checkpointRestoreRun) removeVMs(ctx context.Context, ids []string, cause string) backupipc.BackupCommandResult {
	allGone, destGone := true, false
	var unconfirmed []string
	for _, id := range ids {
		vmRemoved, destRemoved, err := removeImportedVM(ctx, id, r.plan.Dest)
		if destRemoved {
			destGone = true
		}
		if err != nil || !vmRemoved {
			allGone = false
			detail := id
			if err != nil {
				detail += " (" + firstMeaningfulLine(err.Error()) + ")"
			}
			unconfirmed = append(unconfirmed, detail)
		}
	}
	switch {
	case allGone && destGone:
		r.destCreated = false // removed with the VM
		return r.abandon(cause + "; the imported VM was removed")
	case allGone:
		r.stopBeat()
		if err := removeRestoreFolder(r.restoreDir); err != nil {
			slog.Warn("hyperv: restore staging not removed", "dir", r.restoreDir, "error", err.Error())
		}
		return r.pinned(fmt.Sprintf("%s; the imported VM was removed, but its folder %s could not be removed yet; the agent removes it when its backup component next starts.", cause, r.plan.Dest))
	}
	return r.pin(fmt.Sprintf("%s; the removal of the imported VM %q (%s) was not confirmed, so it may still use files in %s and %s. Check Hyper-V Manager and remove it if it is there; the agent then cleans up both folders.",
		cause, r.vmName, strings.Join(unconfirmed, ", "), r.plan.Dest, r.restoreDir))
}

// pin marks the entry pinned and fails with msg, keeping both folders.
func (r *checkpointRestoreRun) pin(msg string) backupipc.BackupCommandResult {
	r.stopBeat()
	return r.pinned(msg)
}

func (r *checkpointRestoreRun) pinned(msg string) backupipc.BackupCommandResult {
	r.entry.State = restoreStatePinned
	_ = r.journal() // the earlier entry on disk still pins both folders
	return fail(msg)
}

// createCheckpointRestoreFolders creates the destination (refusing one that
// exists, as psCreateRestoreDir does) and the plan's subfolders. created is
// set once the destination itself was made by this call.
func createCheckpointRestoreFolders(p checkpointRestorePlan, created *bool) error {
	if err := os.Mkdir(p.Dest, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("restore directory already exists: %s", p.Dest)
		}
		return err
	}
	*created = true
	for _, d := range []string{p.ParentsDir, p.VHDDest, p.StagingVHD, p.StagingConfig} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	return nil
}

// checkpointRestoreGuardTargets watches the staging folder and the
// destination during the download; either volume falling below the floor
// stops it with a *stagingVolumeLowError.
func checkpointRestoreGuardTargets(operation, stagingDir, dest string, stagingBytes, destBytes int64, stagingRemedy string) []guardTarget {
	target := func(dir string, need int64, remedy string) guardTarget {
		return guardTarget{
			Dir: dir, Operation: operation, Need: need,
			Low: func(info volinfo.Info, floor int64) error {
				return &stagingVolumeLowError{
					Operation: operation, Dir: dir, Root: info.Root,
					Free: info.Free, Floor: floor, Need: need,
					Remedy: fmt.Sprintf(remedy, info.Root),
				}
			},
		}
	}
	return []guardTarget{
		target(stagingDir, stagingBytes, stagingRemedy),
		target(dest, destBytes, "Free space on %s (the volume of the host's Hyper-V virtual machine path), or change that path, and restore again."),
	}
}
