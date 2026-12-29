package main

// The Hyper-V checkpoint backup (hyperv_backup with backupMethod
// "checkpoint"): a ProductionOnly checkpoint of the VM, its disks with their
// whole parent chain and its own configuration files uploaded in place from
// the host's volumes, an attested manifest v1, then the checkpoint deleted
// and its merge waited for. Dark: the helper does not advertise the
// capability yet, so no server dispatches it.
//
// Order: refusals (job id, in-place destination, probe) → per-VM lock →
// recovery of this VM's own leftover → volume preflight → journaled intent →
// create → journal live → capture → baselines → guard → uploads → manifest →
// attestation → delete → merge wait → journal clear. Every failure or stop
// after the intent deletes the checkpoint (only one this helper provably
// created) and reports what that cleanup achieved.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// checkpointCrashConsistentRestorable gates the Standard (crash-consistent)
// fallback together with the payload's allowCrashConsistent. A package
// variable so tests can set it; production code never assigns it. It stays
// false: the W06 lab (Step 0a) showed Compare-VM refuses a Standard
// checkpoint's configuration without its .VMRS, and the restore refuses a
// crash-consistent manifest (checkpointNotRestorable).
var checkpointCrashConsistentRestorable = false

// hypervCheckpointProtocolVersion is the Hyper-V checkpoint capability the
// helper advertises in --protocol-info: 1 = backs up with backupMethod
// "checkpoint" and restores hyperv_checkpoint snapshots (#13125 W06, only
// after both passed in the lab through this code).
const hypervCheckpointProtocolVersion = 1

// hypervCheckpointCleanupTimeout bounds the PowerShell steps of a cleanup
// beyond its merge wait.
const hypervCheckpointCleanupTimeout = 5 * time.Minute

const (
	checkpointTypeProduction = "ProductionOnly"
	checkpointTypeStandard   = "Standard"
)

// Exact copy (the classifier reads the tokens; W05a's corpus copies these).
const (
	checkpointNoJobIDMessage = "hyperv_checkpoint_unsupported: this backup was dispatched without a job id, so its snapshot could not be attested. Update the Breeze server, then try again."
	checkpointInPlaceFormat  = "hyperv_checkpoint_unsupported: this backup destination cannot read a VM disk in place (%T); the checkpoint method never stages a local copy. Use the export method for this destination."
	checkpointBusyFormat     = "another backup of VM %q is running on this host; try again when it finishes"
	checkpointLeftoverFormat = "the previous backup checkpoint of VM %q is still being cleaned up (%s); this backup will run once it is gone"
	checkpointRefusedFormat  = "hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM %q: %s. %s"
	checkpointNotConfirmed   = "hyperv_checkpoint_consistency: Hyper-V did not confirm that the checkpoint of VM %q holds no saved memory, so it is not treated as a production checkpoint;"
	checkpointExportSuffix   = " Or back it up with the export method."
	checkpointStoppedFormat  = "backup stopped: the Hyper-V checkpoint backup of VM %q was cancelled"
	checkpointNotDeleted     = "The backup checkpoint %q could not be deleted (%s); the agent retries, and you can also delete it in Hyper-V Manager."
	// A checkpoint with the intent's name that is not provably this
	// helper's: no retry can delete it, so none is promised.
	checkpointLeftInPlace         = "The backup checkpoint %q was left in place (%s). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone."
	checkpointLeftoverNotProvable = "the previous backup checkpoint %q of VM %q was left in place because it is not provably this helper's (%s). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone."

	// The state folder (journal, locks) or a file in it cannot be trusted:
	// %s is the folder, the second %s why. The main agent's start-up
	// ProgramData repair does not reach this folder (it sweeps only the data
	// folder's direct entries unless the data folder itself drifted), so a
	// restart is not offered as the fix.
	checkpointStateUntrustedFormat = "hyperv_checkpoint_unsupported: the agent's Hyper-V checkpoint state folder %s is not private to SYSTEM and Administrators (%s), so checkpoint backups are refused until it is. Remove the folder (it holds only checkpoint backup state) or restrict it to SYSTEM and Administrators; back this VM up with the export method meanwhile."

	checkpointWindowsFix = "Check that the Hyper-V Volume Shadow Copy Requestor integration service is enabled for the VM and running in the guest."
	checkpointLinuxFix   = "Install and start hv_vss_daemon in the guest (on Ubuntu, the linux-cloud-tools package for the running kernel)."
)

// checkpointLinuxGuestMarkers identify a Linux guest by its reported OS name.
var checkpointLinuxGuestMarkers = []string{"linux", "ubuntu", "debian", "centos", "red hat", "rhel", "suse", "fedora", "rocky", "alma", "oracle linux"}

// checkpointGuestFix is how to make production checkpoints work in the guest.
func checkpointGuestFix(guestOS string) string {
	guest := strings.ToLower(guestOS)
	if strings.Contains(guest, "windows") {
		return checkpointWindowsFix
	}
	for _, m := range checkpointLinuxGuestMarkers {
		if strings.Contains(guest, m) {
			return checkpointLinuxFix
		}
	}
	return checkpointWindowsFix + " If it is a Linux guest: " + checkpointLinuxFix
}

// checkpointCausePSWrapper matches the Go and PowerShell wrappers in front of
// a script's own error text ("... powershell.exe failed: exit status 1: ").
var checkpointCausePSWrapper = regexp.MustCompile(`(?s)^.*?failed: exit status \d+: `)

// checkpointCauseCmdlet matches the "Checkpoint-VM : " prefix PowerShell puts
// on a cmdlet's error.
var checkpointCauseCmdlet = regexp.MustCompile(`^[A-Z][A-Za-z]*-[A-Za-z]+ : `)

// checkpointCause is Hyper-V's own reason for a failed create: the first two
// meaningful lines of the script's error text (lab: "Checkpoint operation
// failed." then "Production checkpoints cannot be created."), without the Go
// and PowerShell wrappers and without a trailing period or colon (the copy
// adds its own). An error without a PowerShell wrapper keeps its first
// meaningful line.
func checkpointCause(err error) string {
	msg := err.Error()
	cause := firstMeaningfulLine(msg)
	if loc := checkpointCausePSWrapper.FindStringIndex(msg); loc != nil {
		var kept []string
		for line := range strings.SplitSeq(msg[loc[1]:], "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "At line:") || strings.HasPrefix(line, "+") || strings.HasPrefix(line, "#< CLIXML") {
				continue
			}
			line = checkpointCauseCmdlet.ReplaceAllString(line, "")
			if !strings.HasSuffix(line, ".") {
				line += "."
			}
			kept = append(kept, line)
			if len(kept) == 2 {
				break
			}
		}
		if len(kept) > 0 {
			cause = strings.Join(kept, " ")
		}
	}
	cause = strings.TrimRight(cause, ".: ")
	if cause == "" {
		return "no reason was given"
	}
	return cause
}

// execHypervCheckpointBackup runs a checkpoint backup of VM p.VMName through
// provider. payload is the raw command (encryption was already applied by
// the caller); the engine reads only p. p.ConsistencyType and p.StagingDir
// are ignored.
func execHypervCheckpointBackup(ctx context.Context, p hypervBackupPayload, payload json.RawMessage, mgr *backup.BackupManager, provider providers.BackupProvider) backupipc.BackupCommandResult {
	_ = payload
	start := time.Now()
	if strings.TrimSpace(p.JobID) == "" || mgr.GetAgentID() == "" {
		return fail(checkpointNoJobIDMessage)
	}
	if !backup.CanUploadInPlace(provider) {
		return fail(fmt.Sprintf(checkpointInPlaceFormat, provider))
	}
	if strings.TrimSpace(p.VMName) == "" {
		return fail("invalid Hyper-V backup payload: vmName is required")
	}
	stoppedBefore := fmt.Sprintf(checkpointStoppedFormat, p.VMName) + " before a checkpoint was taken"

	// The journal and the locks must be trustworthy before anything acts on
	// them: the folder is created private when missing, refused (never
	// repaired) when it is not private.
	if err := checkCheckpointState(); err != nil {
		slog.Error("hyperv: refusing a checkpoint backup: the checkpoint state folder cannot be trusted", "folder", hypervCheckpointStateDir(), "reason", checkpointStateReason(err))
		return fail(checkpointStateRefusal(err))
	}

	probe, err := probeCheckpointVM(ctx, p.VMName)
	if err != nil {
		if ctx.Err() != nil {
			return fail(stoppedBefore)
		}
		return fail(err.Error())
	}
	if err := hyperv.CheckpointRefusal(probe); err != nil {
		return fail(err.Error())
	}
	vmID := strings.ToLower(probe.VMID)
	if !hyperv.ValidGUID(vmID) {
		return fail(fmt.Sprintf("the probe of VM %q reported an invalid VM id %q", p.VMName, probe.VMID))
	}

	release, err := acquireVMLock(vmID)
	if errors.Is(err, backup.ErrLockBusy) {
		return fail(fmt.Sprintf(checkpointBusyFormat, p.VMName))
	}
	if errors.Is(err, backup.ErrUntrustedStateDir) {
		slog.Error("hyperv: refusing a checkpoint backup: its VM lock cannot be trusted", "folder", hypervCheckpointStateDir(), "reason", checkpointStateReason(err))
		return fail(checkpointStateRefusal(err))
	}
	if err != nil {
		return fail(fmt.Sprintf("could not take the backup lock of VM %q: %v", p.VMName, err))
	}
	// Released last: after the cleanup of any failure, so no other run of
	// this VM (or the retrier) acts while this one still owns a checkpoint.
	defer release()

	if res, ok := resolveCheckpointLeftover(ctx, p.VMName, vmID); !ok {
		return res
	}
	warnings, err := preflightCheckpointVolumes(p.VMName, checkpointVolumeNeeds(probe), probe.UniqueUploadBytes())
	if err != nil {
		return fail(err.Error())
	}
	if ctx.Err() != nil {
		return fail(stoppedBefore)
	}

	r := &checkpointRun{
		ctx: ctx, p: p, mgr: mgr, provider: provider, probe: probe, vmID: vmID, start: start,
		warnings:   append([]string{}, warnings...),
		snapshotID: backupSnapshotID(provider, func() string { return newHypervSnapshotID(p.VMName) }),
	}
	if res, ok := r.takeCheckpoint(); !ok {
		return res
	}
	return r.backUpCheckpoint()
}

// resolveCheckpointLeftover recovers this VM's journaled backup checkpoint
// from an earlier run (the caller holds the VM's lock). ok is false when one
// is left and could not be cleaned up: the run is refused and the retrier
// keeps trying.
func resolveCheckpointLeftover(ctx context.Context, vmName, vmID string) (backupipc.BackupCommandResult, bool) {
	e, found, err := journalGet(vmID)
	if err != nil {
		return fail(fmt.Sprintf("the checkpoint backup of VM %q did not start: %v", vmName, err)), false
	}
	if !found {
		return backupipc.BackupCommandResult{}, true
	}
	if rerr := recoverCheckpointEntry(ctx, e); rerr != nil {
		if np, ok := errors.AsType[*checkpointNotProvableError](rerr); ok {
			// No retry can delete it: no retrier, and none promised.
			slog.Warn("hyperv: an earlier backup checkpoint is not provably this helper's; refusing the run", "vmId", vmID, "error", rerr.Error())
			return fail(fmt.Sprintf(checkpointLeftoverNotProvable, np.Name, vmName, np.Why)), false
		}
		slog.Warn("hyperv: an earlier backup checkpoint is not cleaned up; refusing the run", "vmId", vmID, "error", rerr.Error())
		checkpointCleanupRetries.start(context.Background(), vmID)
		return fail(fmt.Sprintf(checkpointLeftoverFormat, vmName, firstMeaningfulLine(rerr.Error()))), false
	}
	return backupipc.BackupCommandResult{}, true
}

// checkpointRun is one checkpoint backup after its lock and preflight.
type checkpointRun struct {
	ctx        context.Context
	p          hypervBackupPayload
	mgr        *backup.BackupManager
	provider   providers.BackupProvider
	probe      hyperv.CheckpointProbe
	vmID       string
	start      time.Time
	snapshotID string
	warnings   []string

	// entry is the journal entry of the current checkpoint attempt.
	entry       checkpointJournalEntry
	created     hyperv.CreatedCheckpoint
	cpType      string
	consistency string

	guardCtx  context.Context
	stopGuard func()
}

// recordIntent journals a create intent under a new name before any create.
func (r *checkpointRun) recordIntent() (backupipc.BackupCommandResult, bool) {
	r.entry = checkpointJournalEntry{
		VMID: r.vmID, VMName: r.p.VMName, CheckpointName: hyperv.NewBackupCheckpointName(),
		State: checkpointStateCreating, IntentAt: time.Now().UTC(), OriginalCheckpointType: r.probe.CheckpointType,
	}
	if err := journalPut(r.entry); err != nil {
		return fail(fmt.Sprintf("the checkpoint backup of VM %q did not start: %v", r.p.VMName, err)), false
	}
	return backupipc.BackupCommandResult{}, true
}

// recordLive journals the created checkpoint's GUID. The create script put
// the VM's checkpoint type back before it reported, so the entry no longer
// carries the original (a later recovery must not override an operator's
// change).
func (r *checkpointRun) recordLive(c hyperv.CreatedCheckpoint) (backupipc.BackupCommandResult, bool) {
	r.entry.CheckpointID = strings.ToLower(c.CheckpointID)
	r.entry.LeafPaths = append([]string(nil), c.LiveDiskPaths...)
	r.entry.State = checkpointStateLive
	r.entry.OriginalCheckpointType = ""
	if err := journalPut(r.entry); err != nil {
		cl := r.cleanup(false)
		msg := fmt.Sprintf("the backup checkpoint of VM %q could not be recorded, so nothing was uploaded: %v", r.p.VMName, err)
		return fail(appendCheckpointCleanupNotice(msg, cl)), false
	}
	return backupipc.BackupCommandResult{}, true
}

// takeCheckpoint creates the ProductionOnly checkpoint, or, when production
// is refused and both switches allow it, a Standard one.
func (r *checkpointRun) takeCheckpoint() (backupipc.BackupCommandResult, bool) {
	fallback := r.p.AllowCrashConsistent && checkpointCrashConsistentRestorable
	if res, ok := r.recordIntent(); !ok {
		return res, false
	}
	created, err := createBackupCheckpoint(r.ctx, hyperv.CheckpointRequest{VMID: r.vmID, Name: r.entry.CheckpointName, Type: checkpointTypeProduction})
	if err != nil {
		cl := r.discardFailedCreate(err)
		if r.ctx.Err() != nil {
			return fail(r.stoppedMessage(cl, nil)), false
		}
		refused := fmt.Sprintf(checkpointRefusedFormat, r.p.VMName, checkpointCause(err), checkpointGuestFix(r.probe.GuestOS))
		if !fallback || !cl.Settled {
			return fail(appendCheckpointCleanupNotice(refused+checkpointExportSuffix, cl)), false
		}
		return r.takeStandard(refused, checkpointCause(err))
	}
	if res, ok := r.recordLive(created); !ok {
		return res, false
	}
	if created.IsSaved == nil || *created.IsSaved {
		cl := r.cleanup(false)
		msg := fmt.Sprintf(checkpointNotConfirmed, r.p.VMName)
		if cl.DeleteErr == nil {
			return fail(msg + " it was deleted and nothing was uploaded."), false
		}
		return fail(appendCheckpointCleanupNotice(msg+" nothing was uploaded.", cl)), false
	}
	r.created, r.cpType, r.consistency = created, checkpointTypeProduction, "application"
	return backupipc.BackupCommandResult{}, true
}

// takeStandard is the crash-consistent fallback after production was refused
// (refused is that copy, without the export suffix). The first attempt is
// already cleaned up and its entry removed.
func (r *checkpointRun) takeStandard(refused, cause string) (backupipc.BackupCommandResult, bool) {
	if err := preflightSavedMemory(r.p.VMName, r.probe.SnapshotFileLocation, r.probe.MemoryAssigned); err != nil {
		return fail(err.Error()), false
	}
	if res, ok := r.recordIntent(); !ok {
		return res, false
	}
	created, err := createBackupCheckpoint(r.ctx, hyperv.CheckpointRequest{VMID: r.vmID, Name: r.entry.CheckpointName, Type: checkpointTypeStandard})
	if err != nil {
		cl := r.discardFailedCreate(err)
		if r.ctx.Err() != nil {
			return fail(r.stoppedMessage(cl, nil)), false
		}
		msg := refused + fmt.Sprintf(" A crash-consistent checkpoint was tried instead and failed too: %s.", checkpointCause(err)) + checkpointExportSuffix
		return fail(appendCheckpointCleanupNotice(msg, cl)), false
	}
	if res, ok := r.recordLive(created); !ok {
		return res, false
	}
	r.warnings = append(r.warnings, fmt.Sprintf("Hyper-V could not take an application-consistent checkpoint of VM %q (%s), so this backup is crash-consistent: it holds the disks as if the VM had lost power", r.p.VMName, cause))
	r.created, r.cpType, r.consistency = created, checkpointTypeStandard, "crash"
	return backupipc.BackupCommandResult{}, true
}

// manifestHeader is the manifest's top level for this run's checkpoint.
func (r *checkpointRun) manifestHeader(c hyperv.CapturedCheckpoint) hyperv.CheckpointManifest {
	original := r.created.OriginalCheckpointType
	if original == "" {
		original = r.probe.CheckpointType
	}
	return hyperv.CheckpointManifest{
		ID: r.snapshotID, BackupKind: hyperv.BackupKindCheckpoint, CheckpointSchemaVersion: hyperv.CheckpointSchemaVersion,
		VMID: r.vmID, VMName: r.p.VMName,
		CheckpointID: strings.ToLower(r.created.CheckpointID), CheckpointName: r.created.Name,
		CheckpointType: r.cpType, ConsistencyType: r.consistency, OriginalCheckpointType: original,
		Generation: c.Generation, ConfigurationVersion: c.ConfigurationVersion, VTPM: c.VTPM,
	}
}

// backUpCheckpoint uploads the checkpoint, publishes and attests its
// manifest, then deletes the checkpoint.
func (r *checkpointRun) backUpCheckpoint() backupipc.BackupCommandResult {
	name := r.p.VMName
	capture, err := captureCheckpoint(r.ctx, r.vmID, r.created.CheckpointID)
	if err != nil {
		return r.failAfterCreate(fmt.Errorf("could not read the backup checkpoint of VM %q, so nothing was uploaded: %w", name, err))
	}
	cpID := strings.ToLower(r.created.CheckpointID)
	plan, chainWarnings, err := buildCheckpointUploadPlan(name, r.snapshotID, cpID, capture, r.consistency == "crash")
	if err != nil {
		return r.failAfterCreate(err)
	}
	r.warnings = append(r.warnings, chainWarnings...)
	header := r.manifestHeader(capture)
	header.Timestamp = time.Now().UTC()
	// The graph and every path are checked before any byte moves.
	skeleton := plan.manifest(header, true)
	if err := skeleton.Validate(r.snapshotID); err != nil {
		return r.failAfterCreate(fmt.Errorf("the backup checkpoint of VM %q cannot be described by a valid manifest, so nothing was uploaded: %w", name, err))
	}

	// The checkpoint made these files read-only; the baseline is taken now,
	// after the capture, and every upload must still match it.
	for i := range plan.Files {
		base, err := backup.StatBaseline(plan.Files[i].LocalPath)
		if err != nil {
			return r.failAfterCreate(fmt.Errorf("could not read %s of the backup checkpoint of VM %q: %w", plan.Files[i].LocalPath, name, err))
		}
		plan.Files[i].Baseline = base
	}
	r.guardCtx, r.stopGuard = watchVolumesSpace(r.ctx, checkpointGuardTargets(name, r.created.LiveDiskPaths))
	for i := range plan.Files {
		f := &plan.Files[i]
		d, err := backup.UploadSourceInPlace(r.guardCtx, r.provider, f.LocalPath, f.BackupPath, f.Baseline)
		if err != nil {
			return r.failAfterCreate(fmt.Errorf("failed to upload %s of the checkpoint backup of VM %q: %w", f.SourcePath, name, err))
		}
		f.Digest = d
	}

	header.Timestamp = time.Now().UTC()
	m := plan.manifest(header, false)
	if err := m.Validate(r.snapshotID); err != nil {
		return r.failAfterCreate(fmt.Errorf("the manifest of the checkpoint backup of VM %q is invalid, so nothing was published: %w", name, err))
	}
	obj, err := publishHypervManifestJSON(r.guardCtx, r.provider, r.mgr.GetStagingDir(), r.snapshotID, m)
	if err != nil {
		return r.failAfterCreate(fmt.Errorf("failed to upload Hyper-V manifest: %w", err))
	}
	attestation, attestWarning := attestProviderBackedSnapshot(r.snapshotID, r.p.JobID, r.mgr.GetAgentID(), obj)
	if attestation == nil || attestWarning != "" {
		reason := attestWarning
		if reason == "" {
			reason = "no attestation was produced"
		}
		return r.failAfterCreate(fmt.Errorf("snapshot could not be attested: %s", reason))
	}
	r.stopGuard()

	cl := r.cleanup(false)
	switch {
	case cl.DeleteErr != nil:
		r.warnings = append(r.warnings, fmt.Sprintf("the backup checkpoint %q of VM %q could not be deleted after the backup (%s); the agent retries, and you can also delete it in Hyper-V Manager",
			cl.CheckpointName, name, firstMeaningfulLine(cl.DeleteErr.Error())))
	case !cl.Merged:
		if why, ok := cl.mergeUnconfirmed(); ok {
			r.warnings = append(r.warnings, fmt.Sprintf("the backup checkpoint %q of VM %q was deleted, but the end of the merge could not be confirmed (%s); the agent keeps checking",
				cl.CheckpointName, name, why))
			break
		}
		r.warnings = append(r.warnings, fmt.Sprintf("the backup checkpoint %q of VM %q was deleted, but Hyper-V was still merging its changes back into the VM's disks when the backup finished; the agent keeps checking until the merge is over",
			cl.CheckpointName, name))
	}
	return r.result(m, attestation)
}

// result is the success result: the same shape as the export's, with the
// checkpoint's metadata.
func (r *checkpointRun) result(m hyperv.CheckpointManifest, attestation *backup.AttestationEnvelope) backupipc.BackupCommandResult {
	out := map[string]any{
		"snapshotId":    r.snapshotID,
		"filesBackedUp": len(m.Files),
		"bytesBackedUp": m.Size,
		"backupType":    "application",
		"metadata": map[string]any{
			"backupKind":              hyperv.BackupKindCheckpoint,
			"vmId":                    r.vmID,
			"vmName":                  r.p.VMName,
			"checkpointType":          r.cpType,
			"consistencyType":         r.consistency,
			"checkpointSchemaVersion": hyperv.CheckpointSchemaVersion,
			"diskCount":               len(m.Disks),
			"vtpm":                    m.VTPM,
			"durationMs":              time.Since(r.start).Milliseconds(),
			"storagePrefix":           path.Join("snapshots", r.snapshotID),
			"warnings":                r.warnings,
		},
		"snapshot": map[string]any{
			"id":        r.snapshotID,
			"timestamp": m.Timestamp.Format(time.RFC3339),
			"size":      m.Size,
			"files":     m.Files,
		},
		"attestation": attestation,
	}
	// Omitted, not "", when there is nothing to report (#7466).
	if len(r.warnings) > 0 {
		out["warning"] = strings.Join(r.warnings, "\n")
	}
	return marshalResult(out, nil)
}
