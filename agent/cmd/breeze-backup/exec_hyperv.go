package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/bmr"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/mssql"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/securefs"
)

var (
	runMSSQLBackup  = mssql.RunBackup
	runMSSQLRestore = mssql.RunRestore
	runMSSQLVerify  = mssql.VerifyBackup

	// resolveMSSQLRestoreTargetDir resolves the directory RESTORE/RESTORE
	// VERIFYONLY artifacts must be downloaded into: the same SQL-Server-
	// writable directory RunBackup writes into (D23b). See
	// mssql.ResolveRestoreTargetDir's doc comment.
	resolveMSSQLRestoreTargetDir = mssql.ResolveRestoreTargetDir

	// Hyper-V entry points, as seams so restore wiring is testable off
	// Windows. The import seam is importHypervVM (exec_hyperv_preflight.go).
	hypervRestoreAsVM = hyperv.RestoreAsVM
	hypervInstantBoot = hyperv.InstantBoot
)

// --- MSSQL ---

func execMSSQLDiscover() backupipc.BackupCommandResult {
	instances, err := mssql.DiscoverInstances()
	return marshalResult(instances, err)
}

func execMSSQLBackup(payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		JobID      string `json:"jobId"`
		Instance   string `json:"instance"`
		Database   string `json:"database"`
		BackupType string `json:"backupType"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid MSSQL backup payload: " + err.Error())
	}
	if mgr == nil {
		return fail("backup not configured")
	}
	provider := mgr.GetProvider()
	if provider == nil {
		return fail("backup not configured")
	}
	if err := applyCommandStorageEncryption(provider, payload); err != nil {
		return fail(err.Error())
	}

	// Staged upload copies an interrupted command left behind.
	backup.SweepStaleStagedCopies(mgr.GetStagingDir())
	stagingDir, err := os.MkdirTemp(mgr.GetStagingDir(), "breeze-mssql-*")
	if err != nil {
		return fail("failed to create staging dir: " + err.Error())
	}
	defer func() {
		if err := os.RemoveAll(stagingDir); err != nil {
			slog.Warn("failed to clean up staging dir", "dir", stagingDir, "error", err.Error())
		}
	}()

	result, err := runMSSQLBackup(p.Instance, p.Database, p.BackupType, stagingDir)
	if err != nil {
		return fail(err.Error())
	}

	backupFileInfo, statErr := os.Stat(result.BackupFile)
	if statErr != nil {
		return fail("failed to stat MSSQL backup file: " + statErr.Error())
	}
	snapshotID := backupSnapshotID(provider, func() string { return newMssqlSnapshotID(p.Instance, p.Database) })
	remotePath := path.Join("snapshots", snapshotID, "files", filepath.Base(result.BackupFile))

	// The manifest records the digest of the bytes the upload stored.
	uploaded, err := backup.UploadImmutableWithDigest(context.Background(), provider, mgr.GetStagingDir(), result.BackupFile, remotePath)
	if err != nil {
		removeMssqlBackupFile(result.BackupFile)
		cleanupMssqlSnapshot(provider, snapshotID)
		return fail("failed to upload MSSQL backup: " + err.Error())
	}
	removeMssqlBackupFile(result.BackupFile)
	totalSize := uploaded.Size

	modTime := backupFileInfo.ModTime().UTC()
	snapshot := backup.Snapshot{
		ID:        snapshotID,
		Timestamp: time.Now().UTC(),
		Files: []backup.SnapshotFile{
			{
				SourcePath: filepath.Base(result.BackupFile),
				BackupPath: remotePath,
				Size:       totalSize,
				ModTime:    modTime,
				Checksum:   uploaded.SHA256,
			},
		},
		Size: totalSize,
	}

	manifestObj, err := uploadMssqlSnapshotManifest(provider, mgr.GetStagingDir(), snapshot)
	if err != nil {
		cleanupMssqlSnapshot(provider, snapshotID)
		return fail("failed to upload MSSQL manifest: " + err.Error())
	}
	attestation, attestWarning := attestProviderBackedSnapshot(snapshotID, p.JobID, mgr.GetAgentID(), manifestObj)

	metadata := map[string]any{
		"backupKind":      "mssql_database",
		"instance":        result.InstanceName,
		"instanceName":    result.InstanceName,
		"database":        result.DatabaseName,
		"databaseName":    result.DatabaseName,
		"backupSubtype":   result.BackupType,
		"mssqlBackupType": result.BackupType,
		"backupFileName":  filepath.Base(result.BackupFile),
		"backupFile":      remotePath,
		"storagePrefix":   path.Join("snapshots", snapshotID),
		"compressed":      result.Compressed,
		"durationMs":      result.DurationMs,
		"sizeBytes":       totalSize,
	}
	addMSSQLHeaderMetadata(metadata, result)

	out := map[string]any{
		"snapshotId":    snapshotID,
		"filesBackedUp": 1,
		"bytesBackedUp": totalSize,
		"backupType":    "database",
		"metadata":      metadata,
		"snapshot": map[string]any{
			"id":        snapshot.ID,
			"timestamp": snapshot.Timestamp.Format(time.RFC3339),
			"size":      snapshot.Size,
			"files": []map[string]any{
				{
					"sourcePath": snapshot.Files[0].SourcePath,
					"backupPath": snapshot.Files[0].BackupPath,
					"size":       snapshot.Files[0].Size,
					"modTime":    snapshot.Files[0].ModTime.Format(time.RFC3339),
					"checksum":   snapshot.Files[0].Checksum,
				},
			},
		},
	}
	if attestation != nil {
		out["attestation"] = attestation
	}
	if attestWarning != "" {
		out["warning"] = attestWarning
	}
	return marshalResult(out, nil)
}

// addMSSQLHeaderMetadata adds what the backup header said. A value that could
// not be read is left out. The server takes checkpointLsn as the sign that the
// positions were read by column name: helpers that predate it reported other
// columns as firstLsn, lastLsn and databaseBackupLsn.
//
// baseCheckpointLsn is the checkpointLsn of the full backup that a differential
// or log backup names as its base (DatabaseBackupLSN). It has a key of its own,
// and databaseBackupLsn is never sent: servers that predate baseCheckpointLsn
// compare databaseBackupLsn with the full backup's own value, which names the
// full backup before it.
func addMSSQLHeaderMetadata(metadata map[string]any, result *mssql.BackupResult) {
	positions := map[string]string{
		"firstLsn":      result.FirstLSN,
		"lastLsn":       result.LastLSN,
		"checkpointLsn": result.CheckpointLSN,
	}
	if result.BackupType != "full" {
		positions["baseCheckpointLsn"] = result.DatabaseLSN
	}
	for key, lsn := range positions {
		if lsn != "" {
			metadata[key] = lsn
		}
	}
	if !result.FinishedAt.IsZero() {
		metadata["backupFinishDate"] = result.FinishedAt.UTC().Format(time.RFC3339)
	}
	if result.CopyOnly {
		metadata["isCopyOnly"] = true
	}
}

func execMSSQLRestore(payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		Instance   string `json:"instance"`
		SnapshotID string `json:"snapshotId"`
		BackupFile string `json:"backupFile"`
		TargetDB   string `json:"targetDatabase"`
		NoRecovery bool   `json:"noRecovery"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid MSSQL restore payload: " + err.Error())
	}
	expect, err := mssqlCommandIntegrity(payload, p.SnapshotID, p.BackupFile)
	if err != nil {
		return fail("MSSQL restore: " + err.Error())
	}
	var provider providers.BackupProvider
	if mgr != nil {
		provider = mgr.GetProvider()
	}
	// With an expectation the file is checked before this returns: the
	// runner below is handed only a verified, published path.
	artifactPath, cleanup, warnings, err := resolveMSSQLBackupArtifact(p.Instance, provider, p.SnapshotID, p.BackupFile, expect)
	if err != nil {
		return fail(err.Error())
	}
	if cleanup != nil {
		defer cleanup()
	}
	result, err := runMSSQLRestore(p.Instance, artifactPath, p.TargetDB, p.NoRecovery)
	if result != nil {
		result.Warnings = append(result.Warnings, withUnattestedWarning(warnings, expect)...)
	}
	return marshalResult(result, err)
}

func execMSSQLVerify(payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		Instance   string `json:"instance"`
		SnapshotID string `json:"snapshotId"`
		BackupFile string `json:"backupFile"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid MSSQL verify payload: " + err.Error())
	}
	// Verify resolves the backup file exactly like restore, so with an
	// expectation it also only ever verifies bytes that passed the checks.
	expect, err := mssqlCommandIntegrity(payload, p.SnapshotID, p.BackupFile)
	if err != nil {
		return fail("MSSQL verify: " + err.Error())
	}
	var provider providers.BackupProvider
	if mgr != nil {
		provider = mgr.GetProvider()
	}
	artifactPath, cleanup, warnings, err := resolveMSSQLBackupArtifact(p.Instance, provider, p.SnapshotID, p.BackupFile, expect)
	if err != nil {
		return fail(err.Error())
	}
	if cleanup != nil {
		defer cleanup()
	}
	result, err := runMSSQLVerify(p.Instance, artifactPath)
	if result != nil {
		result.Warnings = append(result.Warnings, withUnattestedWarning(warnings, expect)...)
	}
	return marshalResult(result, err)
}

// --- Hyper-V ---

func execHypervDiscover() backupipc.BackupCommandResult {
	vms, err := hyperv.DiscoverVMs()
	return marshalResult(vms, err)
}

// hypervBackupPayload is the hyperv_backup command's payload.
type hypervBackupPayload struct {
	JobID           string `json:"jobId"`
	VMName          string `json:"vmName"`
	ConsistencyType string `json:"consistencyType"`
	// The device policy's staging location (#13125 W03); wins over
	// agent.yaml and the default. The checkpoint method ignores it.
	StagingDir string `json:"stagingDir"`
	// BackupMethod selects the engine: "checkpoint" runs
	// execHypervCheckpointBackup; "" or "export" runs the export below.
	BackupMethod string `json:"backupMethod"`
	// AllowCrashConsistent permits the checkpoint method's Standard
	// checkpoint fallback, which also needs checkpointCrashConsistentRestorable.
	AllowCrashConsistent bool `json:"allowCrashConsistent"`
}

// execHypervBackup exports a VM into staging and uploads it. Cancelling ctx
// stops the run (backup_stop); a staging volume that runs low while it
// exports or uploads stops it too (watchStagingSpace). backupMethod
// "checkpoint" runs the checkpoint engine instead.
func execHypervBackup(ctx context.Context, payload json.RawMessage, mgr *backup.BackupManager) (res backupipc.BackupCommandResult) {
	var p hypervBackupPayload
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid Hyper-V backup payload: " + err.Error())
	}
	if mgr == nil {
		return fail("backup not configured")
	}
	provider := mgr.GetProvider()
	if provider == nil {
		return fail("backup not configured")
	}
	if err := applyCommandStorageEncryption(provider, payload); err != nil {
		return fail(err.Error())
	}
	switch p.BackupMethod {
	case "checkpoint":
		return execHypervCheckpointBackup(ctx, p, payload, mgr, provider)
	case "", "export":
	default:
		return fail(fmt.Sprintf("unknown Hyper-V backup method %q", p.BackupMethod))
	}

	// #5460: Export-VM writes the whole VM into staging before a byte is
	// uploaded. Refuse up front when the staging volume cannot hold it,
	// instead of failing after a multi-GB export.
	est, estErr := estimateHypervExport(ctx, p.VMName)
	if ctx.Err() != nil {
		// A stop during the estimate is a stop, not a size it could not read.
		if estErr != nil {
			slog.Info("hyperv: backup stopped during the size estimate", "vm", p.VMName, "error", estErr.Error())
		}
		return fail(fmt.Sprintf("backup stopped: the Hyper-V export of VM %q was cancelled before it started", p.VMName))
	}
	// #13127: with no backup_staging_dir, a volume is chosen for this VM.
	// W03: a policy staging location wins over both.
	staging, err := resolveHypervExportStaging(p.StagingDir, mgr, p.VMName, est, estErr)
	if err != nil {
		return fail(err.Error())
	}
	stagingBase, preflightWarnings := staging.Base, staging.Warnings
	if w := hypervPassThroughWarning(p.VMName, est.PassThroughDisks); w != "" {
		slog.Warn("hyperv: " + w)
		preflightWarnings = append(preflightWarnings, w)
	}

	// Every return below — export failure, upload failure, manifest failure
	// and success — removes the staged export (#5460). A helper killed
	// mid-export is covered by sweepOrphanedHypervStaging at startup.
	// Staged upload copies an interrupted command left behind.
	backup.SweepStaleStagedCopies(stagingBase)
	stagingDir, err := os.MkdirTemp(stagingBase, "breeze-hyperv-*")
	if err != nil {
		return fail("failed to create staging dir: " + err.Error())
	}
	stopHeartbeat := startHypervStagingHeartbeat(stagingDir, hypervStagingHeartbeatInterval)
	operation := fmt.Sprintf("the Hyper-V export of VM %q", p.VMName)
	remedy := staging.Source.remedy()
	guardCtx, stopGuard := watchStagingSpace(ctx, stagingDir, operation, est.Bytes, remedy.space)
	defer func() { finishHypervStaging(&res, stagingDir, stopGuard, stopHeartbeat) }()
	// stopped maps a failure after the guard or the caller cancelled the run
	// to the message that names why, keeping what the export left behind on
	// the host (a VM still Saved, an export job still running): that message
	// replaces err, which is logged.
	stopped := func(err error, left *hyperv.ExportLeftBehind) (backupipc.BackupCommandResult, bool) {
		r, ok := hypervStoppedResult(ctx, guardCtx,
			fmt.Sprintf("backup stopped: the Hyper-V export of VM %q was cancelled; the partial export was removed", p.VMName))
		if !ok {
			return r, false
		}
		slog.Warn("hyperv: backup stopped", "vm", p.VMName, "error", err.Error())
		if l, found := errors.AsType[*hyperv.ExportLeftBehind](err); found {
			left = l
		}
		r.Stderr = appendHypervNotice(r.Stderr, left.Notice())
		return r, true
	}

	result, err := exportHypervVM(guardCtx, p.VMName, stagingDir, p.ConsistencyType)
	if err != nil {
		if r, ok := stopped(err, nil); ok {
			return r
		}
		if hypervExportRanOutOfSpace(err) {
			slog.Error("hyperv: export ran out of space on the staging volume", "vm", p.VMName, "dir", stagingDir, "error", err.Error())
			return fail(appendHypervNotice(hypervExportOutOfSpaceMessage(operation, stagingDir, err, remedy.space), hypervLeftBehindNotice(err)))
		}
		return fail(appendHypervNotice(err.Error(), hypervLeftBehindNotice(err)))
	}
	warnings := append(preflightWarnings, result.Warnings...)

	snapshotID := backupSnapshotID(provider, func() string { return newHypervSnapshotID(p.VMName) })
	prefix := path.Join("snapshots", snapshotID)

	var fileCount int
	var totalSize int64
	manifestFiles := make([]hypervSnapshotManifestFile, 0)
	err = filepath.WalkDir(stagingDir, func(localPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		relPath, relErr := filepath.Rel(stagingDir, localPath)
		if relErr != nil {
			return fmt.Errorf("cannot compute relative path for %s: %w", localPath, relErr)
		}
		if relPath == hypervStagingAliveMarker {
			return nil // our liveness marker, not part of the VM export
		}
		normalizedRelPath := filepath.ToSlash(relPath)
		remotePath := path.Join(prefix, "files", normalizedRelPath)
		var modTime time.Time
		if info, infoErr := d.Info(); infoErr != nil {
			slog.Warn("failed to stat file during backup upload, modification time unknown",
				"path", localPath, "error", infoErr.Error())
		} else {
			modTime = info.ModTime().UTC()
		}
		// Size and checksum are the digest of the bytes the upload stored.
		uploaded, uploadErr := backup.UploadImmutableWithDigest(guardCtx, provider, stagingBase, localPath, remotePath)
		if uploadErr != nil {
			return uploadErr
		}
		totalSize += uploaded.Size
		fileCount++
		manifestFiles = append(manifestFiles, hypervSnapshotManifestFile{
			SourcePath: normalizedRelPath,
			BackupPath: remotePath,
			Size:       uploaded.Size,
			ModTime:    modTime,
			Checksum:   uploaded.SHA256,
		})
		return nil
	})
	if err != nil {
		if r, ok := stopped(err, result.LeftBehind); ok {
			return r
		}
		return fail(appendHypervNotice("failed to upload Hyper-V export: "+err.Error(), result.LeftBehind.Notice()))
	}

	manifest := hypervSnapshotManifest{
		ID:              snapshotID,
		VMName:          p.VMName,
		Timestamp:       time.Now().UTC(),
		ConsistencyType: p.ConsistencyType,
		ExportRoot:      filepath.ToSlash(filepath.Base(result.ExportPath)),
		Files:           manifestFiles,
		Size:            totalSize,
	}
	manifestObj, err := uploadHypervSnapshotManifest(provider, stagingBase, manifest)
	if err != nil {
		cleanupHypervSnapshot(provider, snapshotID)
		return fail(appendHypervNotice("failed to upload Hyper-V manifest: "+err.Error(), result.LeftBehind.Notice()))
	}
	attestation, attestWarning := attestProviderBackedSnapshot(snapshotID, p.JobID, mgr.GetAgentID(), manifestObj)
	if attestWarning != "" {
		warnings = append(warnings, attestWarning)
	}

	out := map[string]any{
		"snapshotId":    snapshotID,
		"filesBackedUp": fileCount,
		"bytesBackedUp": totalSize,
		"backupType":    "application",
		"metadata": map[string]any{
			"backupKind":       "hyperv_export",
			"vmName":           result.VMName,
			"consistencyType":  result.ConsistencyType,
			"durationMs":       result.DurationMs,
			"warnings":         warnings,
			"storagePrefix":    path.Join("snapshots", snapshotID),
			"exportArtifactId": snapshotID,
			"exportRoot":       manifest.ExportRoot,
			// Where the export was staged, and what chose it (policy,
			// agent_yaml or default).
			"stagingDir":    stagingBase,
			"stagingSource": string(staging.Source),
		},
		"snapshot": map[string]any{
			"id":        snapshotID,
			"timestamp": manifest.Timestamp.Format(time.RFC3339),
			"size":      totalSize,
			"files":     manifestFiles,
		},
	}
	// Omitted, not "", when there is nothing to report (#7466): a blank warning
	// reads as "no warning" to the server, but older servers refused it.
	if len(warnings) > 0 {
		out["warning"] = strings.Join(warnings, "\n")
	}
	if attestation != nil {
		out["attestation"] = attestation
	}
	return marshalResult(out, nil)
}

// hypervRestoreParams is the hyperv_restore payload.
type hypervRestoreParams struct {
	SnapshotID    string `json:"snapshotId"`
	VMName        string `json:"vmName"`
	GenerateNewID bool   `json:"generateNewId"`
	// The target device policy's staging location (#13125 W03).
	StagingDir string `json:"stagingDir"`
	// BackupKind is the kind the server selected ("hyperv_export" or
	// "hyperv_checkpoint"). The manifest decides the reader; this is a
	// cross-check (#13125 W06). Older servers do not send it.
	BackupKind string `json:"backupKind"`
}

func execHypervRestore(ctx context.Context, payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p hypervRestoreParams
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid Hyper-V restore payload: " + err.Error())
	}
	if mgr == nil {
		return fail("backup not configured")
	}

	expect, err := appRestoreIntegrity(payload, p.SnapshotID)
	if err != nil {
		return fail("Hyper-V restore: " + err.Error())
	}

	provider := mgr.GetProvider()
	// The manifest's bytes are read once (checked against the attestation
	// when there is one), and its own kind chooses the reader.
	data, integrityWarnings, err := readHypervSnapshotManifestBytes(p.SnapshotID, provider, expect)
	if err != nil {
		return fail("failed to download Hyper-V snapshot manifest: " + err.Error())
	}
	kind, err := hypervManifestKind(data)
	if err != nil {
		return fail("Hyper-V restore: " + err.Error())
	}
	if p.BackupKind != "" && p.BackupKind != kind {
		return fail(fmt.Sprintf("Hyper-V restore: the snapshot is a %s backup but the restore asked for %s; nothing was restored", kind, p.BackupKind))
	}
	if kind == hyperv.BackupKindCheckpoint {
		var m hyperv.CheckpointManifest
		if err := json.Unmarshal(data, &m); err != nil {
			return fail(checkpointManifestRefusal(err))
		}
		return execHypervCheckpointRestore(ctx, p, &m, provider, mgr, expect, integrityWarnings)
	}
	manifest, err := parseHypervExportManifest(data, p.SnapshotID)
	if err != nil {
		return fail("failed to download Hyper-V snapshot manifest: " + err.Error())
	}
	return execHypervExportRestore(ctx, p, manifest, provider, mgr, expect, integrityWarnings)
}

// execHypervExportRestore restores a hyperv_export snapshot (today's path).
func execHypervExportRestore(ctx context.Context, p hypervRestoreParams, manifest *hypervSnapshotManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, integrityWarnings []string) (res backupipc.BackupCommandResult) {
	// #5460: the download stages a full copy of the export, and Import-VM
	// -Copy then writes a second one into the host's virtual hard disk path.
	// #13127: with no backup_staging_dir, a volume is chosen for this restore.
	staging, err := resolveHypervRestoreStaging(p.StagingDir, mgr, manifest)
	if err != nil {
		return fail(err.Error())
	}
	preflightWarnings := staging.Warnings

	restoreDir, err := os.MkdirTemp(staging.Base, "breeze-hyperv-restore-*")
	if err != nil {
		return fail("failed to create Hyper-V restore staging dir: " + err.Error())
	}
	stopHeartbeat := startHypervStagingHeartbeat(restoreDir, hypervStagingHeartbeatInterval)
	// The guard covers the download, which stages a full copy of the export.
	// Import-VM -Copy writes to the host's virtual hard disk path, not staging,
	// and is never interrupted once started.
	operation := fmt.Sprintf("the Hyper-V restore of snapshot %q", manifest.ID)
	guardCtx, stopGuard := watchStagingSpace(ctx, restoreDir, operation, hypervManifestSize(manifest), staging.Source.remedy().space)
	defer func() { finishHypervStaging(&res, restoreDir, stopGuard, stopHeartbeat) }()

	fileWarnings, err := restoreHypervSnapshotFiles(guardCtx, provider, manifest, restoreDir, expect)
	stopGuard()
	// A stop that lands after the last file still keeps Import-VM from
	// starting.
	if r, ok := hypervStoppedResult(ctx, guardCtx,
		fmt.Sprintf("backup stopped: the Hyper-V restore of snapshot %q was cancelled; the partial download was removed", manifest.ID)); ok {
		if err != nil {
			slog.Warn("hyperv: restore stopped", "snapshotId", manifest.ID, "error", err.Error())
		}
		return r
	}
	if err != nil {
		return fail("failed to restore Hyper-V snapshot files: " + err.Error())
	}
	integrityWarnings = withUnattestedWarning(append(integrityWarnings, fileWarnings...), expect)

	importRoot, err := hypervImportRoot(manifest, restoreDir)
	if err != nil {
		return fail("failed to locate Hyper-V import root: " + err.Error())
	}

	// Restores always import as a copy with a new VM ID so the restored VM can
	// never collide with (or be mistaken for) the VM it was exported from.
	if !p.GenerateNewID {
		slog.Info("hyperv restore: generateNewId=false ignored; restores always import with a new VM ID",
			"snapshotId", p.SnapshotID)
	}
	vmName := hypervRestoreVMName(p.VMName, manifest.VMName, time.Now())
	result, err := importHypervVM(importRoot, vmName)
	if extra := append(preflightWarnings, integrityWarnings...); result != nil && len(extra) > 0 {
		result.Warnings = append(extra, result.Warnings...)
	}
	return marshalResult(result, err)
}

// hypervRestoreVMName returns the name the restored VM is created under: the
// requested name, or "<source>-restored-<UTC timestamp>" so a restore without
// an explicit name never reuses the name of the VM it was exported from.
func hypervRestoreVMName(requested, source string, now time.Time) string {
	if name := strings.TrimSpace(requested); name != "" {
		return name
	}
	base := strings.TrimSpace(source)
	if base == "" {
		base = "vm"
	}
	return base + "-restored-" + now.UTC().Format("20060102T150405Z")
}

func execHypervCheckpoint(payload json.RawMessage) backupipc.BackupCommandResult {
	var p struct {
		VMName       string `json:"vmName"`
		Action       string `json:"action"`
		CheckpointID string `json:"checkpointName"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid Hyper-V checkpoint payload: " + err.Error())
	}
	result, err := hyperv.ManageCheckpoint(p.VMName, p.Action, p.CheckpointID)
	return marshalResult(result, err)
}

func execHypervVMState(payload json.RawMessage) backupipc.BackupCommandResult {
	var p struct {
		VMName      string `json:"vmName"`
		TargetState string `json:"targetState"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid Hyper-V VM state payload: " + err.Error())
	}
	result, err := hyperv.ChangeVMState(p.VMName, p.TargetState)
	return marshalResult(result, err)
}

type hypervSnapshotManifest struct {
	ID              string                       `json:"id"`
	VMName          string                       `json:"vmName"`
	Timestamp       time.Time                    `json:"timestamp"`
	ConsistencyType string                       `json:"consistencyType,omitempty"`
	ExportRoot      string                       `json:"exportRoot"`
	Files           []hypervSnapshotManifestFile `json:"files"`
	Size            int64                        `json:"size"`
}

type hypervSnapshotManifestFile struct {
	SourcePath string    `json:"sourcePath"`
	BackupPath string    `json:"backupPath"`
	Size       int64     `json:"size"`
	ModTime    time.Time `json:"modTime,omitempty"`
	// Checksum is the lowercase-hex SHA-256 of the bytes stored at
	// BackupPath (the digest of the upload). Empty only in manifests
	// written before it was recorded.
	Checksum string `json:"checksum"`
}

// uploadHypervSnapshotManifest publishes manifest as the snapshot's
// manifest.json and returns it with the digest of the uploaded bytes.
func uploadHypervSnapshotManifest(provider providers.BackupProvider, stagingDir string, manifest hypervSnapshotManifest) (backup.PublishedObject, error) {
	return publishHypervManifestJSON(context.Background(), provider, stagingDir, manifest.ID, manifest)
}

// publishHypervManifestJSON publishes manifest, JSON-encoded, as snapshot
// snapshotID's manifest.json (the key attestation and restore read) and
// returns it with the digest of the uploaded bytes.
func publishHypervManifestJSON(ctx context.Context, provider providers.BackupProvider, stagingDir, snapshotID string, manifest any) (backup.PublishedObject, error) {
	tempFile, err := os.CreateTemp("", "hyperv-manifest-*.json")
	if err != nil {
		return backup.PublishedObject{}, err
	}
	tempPath := tempFile.Name()
	encoder := json.NewEncoder(tempFile)
	if err := encoder.Encode(manifest); err != nil {
		_ = tempFile.Close()
		_ = os.Remove(tempPath)
		return backup.PublishedObject{}, err
	}
	if err := tempFile.Close(); err != nil {
		_ = os.Remove(tempPath)
		return backup.PublishedObject{}, err
	}
	defer os.Remove(tempPath)

	return backup.PublishControlObject(ctx, provider, stagingDir, backup.AttestationRoleManifest, snapshotID, tempPath)
}

func downloadHypervSnapshotManifest(snapshotID string, provider providers.BackupProvider) (*hypervSnapshotManifest, error) {
	manifest, _, err := downloadHypervSnapshotManifestChecked(snapshotID, provider, nil)
	return manifest, err
}

// downloadHypervSnapshotManifestChecked reads the snapshot's export
// manifest; with an attested expectation its bytes are checked against the
// attestation before they are parsed.
func downloadHypervSnapshotManifestChecked(snapshotID string, provider providers.BackupProvider, expect *integrity.Expectation) (*hypervSnapshotManifest, []string, error) {
	data, warnings, err := readHypervSnapshotManifestBytes(snapshotID, provider, expect)
	if err != nil {
		return nil, nil, err
	}
	manifest, err := parseHypervExportManifest(data, snapshotID)
	if err != nil {
		return nil, nil, err
	}
	return manifest, warnings, nil
}

// readHypervSnapshotManifestBytes returns the bytes of the snapshot's
// manifest.json, checked against the attestation when expect is attested.
func readHypervSnapshotManifestBytes(snapshotID string, provider providers.BackupProvider, expect *integrity.Expectation) ([]byte, []string, error) {
	if snapshotID == "" {
		return nil, nil, fmt.Errorf("snapshotId is required")
	}
	return readAppSnapshotManifest(context.Background(), provider, snapshotID, "hyperv-manifest-*.json", expect)
}

// parseHypervExportManifest decodes a hyperv_export manifest; one without an
// id takes the requested snapshot id.
func parseHypervExportManifest(data []byte, snapshotID string) (*hypervSnapshotManifest, error) {
	var manifest hypervSnapshotManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, err
	}
	if manifest.ID == "" {
		manifest.ID = snapshotID
	}
	return &manifest, nil
}

// restoreHypervSnapshotFiles places every export file under restoreDir. With
// an expectation each file is staged beside its final path, checked against
// its manifest entry (integrity.CheckStoredBytes: exact size and SHA-256 when
// attested) and only then renamed into place; the first file that fails
// fails the restore, so Import-VM never runs on unchecked bytes. Without one
// files are downloaded straight into place, as before. Cancelling ctx stops
// the download. It returns the check's warnings.
func restoreHypervSnapshotFiles(ctx context.Context, provider providers.BackupProvider, manifest *hypervSnapshotManifest, restoreDir string, expect *integrity.Expectation) ([]string, error) {
	if manifest == nil {
		return nil, fmt.Errorf("manifest is required")
	}
	restoreRoot := filepath.Clean(restoreDir)
	// Entries without a backup path are left out of the download plan; each
	// still fails at its own Download below, as before.
	keys := make([]string, 0, len(manifest.Files))
	for _, file := range manifest.Files {
		// Export files land on NTFS under their recorded names; a name
		// Windows would store differently (a device name, a stream
		// separator, a trailing dot or space) is refused before anything
		// is fetched.
		if err := securefs.ValidateWindowsComponents(file.SourcePath); err != nil {
			return nil, fmt.Errorf("invalid export path %q: %w", file.SourcePath, err)
		}
		if file.BackupPath != "" {
			keys = append(keys, file.BackupPath)
		}
	}
	providers.PrepareDownloads(provider, keys)
	var warnings []string
	for _, file := range manifest.Files {
		relativePath := filepath.Clean(filepath.FromSlash(file.SourcePath))
		targetPath := filepath.Join(restoreRoot, relativePath)
		cleanTarget := filepath.Clean(targetPath)
		if cleanTarget != restoreRoot && !strings.HasPrefix(cleanTarget, restoreRoot+string(filepath.Separator)) {
			return nil, fmt.Errorf("invalid export path %q", file.SourcePath)
		}
		if err := os.MkdirAll(filepath.Dir(cleanTarget), 0o755); err != nil {
			return nil, err
		}
		if expect.Present() {
			want := integrity.Stored{Size: file.Size, SHA256: file.Checksum}
			_, w, err := integrity.StageAndPublish(ctx, provider, file.BackupPath, cleanTarget, want, expect)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", file.SourcePath, err)
			}
			warnings = append(warnings, w...)
			continue
		}
		if err := downloadHypervFile(ctx, provider, file.BackupPath, cleanTarget); err != nil {
			return nil, err
		}
	}
	return warnings, nil
}

// downloadHypervFile uses the provider's cancellable download when it has one
// (every production provider), so a stop or the staging guard ends a transfer
// mid-file. Otherwise it checks ctx before the plain Download.
func downloadHypervFile(ctx context.Context, provider providers.BackupProvider, key, target string) error {
	if cd, ok := provider.(providers.ContextDownloader); ok {
		return cd.DownloadContext(ctx, key, target)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return provider.Download(key, target)
}

func hypervImportRoot(manifest *hypervSnapshotManifest, restoreDir string) (string, error) {
	if manifest == nil {
		return "", fmt.Errorf("manifest is required")
	}
	exportRoot := strings.Trim(strings.TrimSpace(manifest.ExportRoot), "/")
	if exportRoot == "" && len(manifest.Files) > 0 {
		first := filepath.ToSlash(manifest.Files[0].SourcePath)
		if first != "" {
			parts := strings.SplitN(first, "/", 2)
			exportRoot = parts[0]
		}
	}
	if exportRoot == "" {
		return "", fmt.Errorf("manifest export root is missing")
	}
	importRoot := filepath.Join(restoreDir, filepath.FromSlash(exportRoot))
	if _, err := os.Stat(importRoot); err != nil {
		return "", err
	}
	return importRoot, nil
}

func cleanupHypervSnapshot(provider providers.BackupProvider, snapshotID string) {
	_ = removeHypervSnapshotObjects(provider, snapshotID)
}

// removeHypervSnapshotObjects is cleanupHypervSnapshot (the same calls and
// log lines) returning an error when the listing or any delete failed, so a
// caller can say whether the uploaded objects are gone.
func removeHypervSnapshotObjects(provider providers.BackupProvider, snapshotID string) error {
	items, err := provider.List(path.Join("snapshots", snapshotID))
	if err != nil {
		slog.Warn("failed to list Hyper-V snapshot for cleanup", "snapshotId", snapshotID, "error", err.Error())
		return fmt.Errorf("could not list the uploaded objects: %w", err)
	}
	failed := 0
	var first error
	for _, item := range items {
		if err := provider.Delete(item); err != nil {
			slog.Warn("failed to delete Hyper-V snapshot item", "item", item, "error", err.Error())
			failed++
			if first == nil {
				first = err
			}
		}
	}
	if failed > 0 {
		return fmt.Errorf("could not delete %d of %d uploaded objects: %w", failed, len(items), first)
	}
	return nil
}

// uploadMssqlSnapshotManifest publishes snapshot as its manifest.json and
// returns it with the digest of the uploaded bytes.
func uploadMssqlSnapshotManifest(provider providers.BackupProvider, stagingDir string, snapshot backup.Snapshot) (backup.PublishedObject, error) {
	tempFile, err := os.CreateTemp("", "mssql-manifest-*.json")
	if err != nil {
		return backup.PublishedObject{}, err
	}
	tempPath := tempFile.Name()
	encoder := json.NewEncoder(tempFile)
	if err := encoder.Encode(snapshot); err != nil {
		_ = tempFile.Close()
		_ = os.Remove(tempPath)
		return backup.PublishedObject{}, err
	}
	if err := tempFile.Close(); err != nil {
		_ = os.Remove(tempPath)
		return backup.PublishedObject{}, err
	}
	defer os.Remove(tempPath)

	return backup.PublishControlObject(context.Background(), provider, stagingDir, backup.AttestationRoleManifest, snapshot.ID, tempPath)
}

// attestProviderBackedSnapshot builds the attestation for a database or VM
// backup: its manifest is the only control object and it never has a base.
// No attestation (and no warning) without a dispatched job id or an enrolled
// agent id — the server cannot bind one. A statement that cannot be built
// returns a warning instead.
func attestProviderBackedSnapshot(snapshotID, jobID, agentID string, manifest backup.PublishedObject) (*backup.AttestationEnvelope, string) {
	if jobID == "" || agentID == "" {
		return nil, ""
	}
	env, err := backup.NewAttestationEnvelope(snapshotID, jobID, agentID, nil, nil,
		map[string]backup.PublishedObject{backup.AttestationRoleManifest: manifest})
	if err != nil {
		slog.Warn("snapshot published without an attestation", "snapshotId", snapshotID, "error", err.Error())
		return nil, "attestation_unavailable: " + err.Error()
	}
	return env, ""
}

// downloadMssqlSnapshotManifest reads the snapshot's manifest; with an
// attested expectation its bytes are checked against the attestation before
// they are parsed.
func downloadMssqlSnapshotManifest(provider providers.BackupProvider, snapshotID string, expect *integrity.Expectation) (*backup.Snapshot, []string, error) {
	if provider == nil {
		return nil, nil, fmt.Errorf("backup provider is required")
	}
	if snapshotID == "" {
		return nil, nil, fmt.Errorf("snapshotId is required")
	}

	data, warnings, err := readAppSnapshotManifest(context.Background(), provider, snapshotID, "mssql-manifest-*.json", expect)
	if err != nil {
		return nil, nil, err
	}

	var snapshot backup.Snapshot
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return nil, nil, err
	}
	if snapshot.ID == "" {
		snapshot.ID = snapshotID
	}
	return &snapshot, warnings, nil
}

// removeMssqlBackupFile deletes the local .bak/.trn file once execMSSQLBackup
// is done with it, on both the success and upload-failure paths.
//
// D23: RunBackup no longer writes into the staging directory this function
// created (mssql.RunBackup now resolves its own directory that the SQL
// Server service account, not the Breeze helper, can write to), so the
// deferred os.RemoveAll(stagingDir) in execMSSQLBackup no longer reaches
// the real backup file — it would otherwise accumulate forever in SQL
// Server's default backup directory or the ProgramData fallback.
func removeMssqlBackupFile(localPath string) {
	if err := os.Remove(localPath); err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("failed to remove local MSSQL backup file", "file", localPath, "error", err.Error())
		}
		return
	}
	slog.Debug("removed local MSSQL backup file", "file", localPath)
}

func cleanupMssqlSnapshot(provider providers.BackupProvider, snapshotID string) {
	if provider == nil || snapshotID == "" {
		return
	}
	items, err := provider.List(path.Join("snapshots", snapshotID))
	if err != nil {
		slog.Warn("failed to list MSSQL snapshot for cleanup", "snapshotId", snapshotID, "error", err.Error())
		return
	}
	for _, item := range items {
		if err := provider.Delete(item); err != nil {
			slog.Warn("failed to delete MSSQL snapshot item", "item", item, "error", err.Error())
		}
	}
}

func newMssqlSnapshotID(instance, database string) string {
	slug := strings.ToLower(strings.TrimSpace(instance + "-" + database))
	slug = strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z':
			return r
		case r >= '0' && r <= '9':
			return r
		default:
			return '-'
		}
	}, slug)
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = "db"
	}

	random := make([]byte, 4)
	if _, err := rand.Read(random); err != nil {
		return fmt.Sprintf("mssql-%s-%d", slug, time.Now().UnixNano())
	}
	return fmt.Sprintf("mssql-%s-%d-%x", slug, time.Now().Unix(), random)
}

// mssqlCommandIntegrity reads an MSSQL restore/verify command's integrity
// block. The snapshot it must name is snapshotID or, for a payload that
// names its backup file by snapshot path, that path's snapshot.
func mssqlCommandIntegrity(payload json.RawMessage, snapshotID, backupFile string) (*integrity.Expectation, error) {
	if snapshotID == "" {
		snapshotID = mssqlSnapshotIDFromArtifactPath(path.Clean(filepath.ToSlash(strings.TrimSpace(backupFile))))
	}
	return appRestoreIntegrity(payload, snapshotID)
}

// errMSSQLArtifactNotFromSnapshot: with an integrity expectation, the backup
// file must be read from the snapshot's manifest, never from a local path or
// a raw storage key.
var errMSSQLArtifactNotFromSnapshot = fmt.Errorf("an integrity-checked MSSQL restore must read its backup file from the snapshot")

// resolveMSSQLBackupArtifact locates the local file RESTORE / RESTORE
// VERIFYONLY should read: either an already-local path the caller supplied
// directly, or a remote artifact downloaded via downloadMSSQLArtifact —
// see that function's doc comment for why the download destination isn't a
// process-local staging directory (D23b). With an expectation the artifact
// comes from the snapshot's (checked) manifest and is checked against its
// entry before its path is returned. It returns the checks' warnings.
func resolveMSSQLBackupArtifact(instance string, provider providers.BackupProvider, snapshotID, backupFile string, expect *integrity.Expectation) (string, func(), []string, error) {
	if backupFile != "" {
		if err := mssql.ValidateBackupArtifactPath(backupFile); err != nil {
			return "", nil, nil, err
		}
	}
	if isBrokeredProvider(provider) {
		return resolveBrokeredMSSQLArtifact(instance, provider, snapshotID, backupFile, expect)
	}
	if snapshotID != "" {
		return stageMSSQLSnapshotArtifact(instance, provider, snapshotID, expect)
	}

	trimmed := strings.TrimSpace(backupFile)
	if trimmed == "" {
		return "", nil, nil, fmt.Errorf("backup file path is required")
	}
	if filepath.IsAbs(trimmed) && !expect.Present() {
		if _, err := os.Stat(trimmed); err == nil {
			return trimmed, nil, nil, nil
		}
	}

	if provider == nil {
		return "", nil, nil, fmt.Errorf("backup provider is required")
	}

	cleaned := path.Clean(filepath.ToSlash(trimmed))
	if snapshotIDFromPath := mssqlSnapshotIDFromArtifactPath(cleaned); snapshotIDFromPath != "" {
		return stageMSSQLSnapshotArtifact(instance, provider, snapshotIDFromPath, expect)
	}
	if expect.Present() {
		return "", nil, nil, errMSSQLArtifactNotFromSnapshot
	}

	return downloadMSSQLArtifact(instance, provider, cleaned, filepath.Base(cleaned), integrity.Stored{}, nil)
}

func stageMSSQLSnapshotArtifact(instance string, provider providers.BackupProvider, snapshotID string, expect *integrity.Expectation) (string, func(), []string, error) {
	if provider == nil {
		return "", nil, nil, fmt.Errorf("backup provider is required")
	}
	manifest, warnings, err := downloadMssqlSnapshotManifest(provider, snapshotID, expect)
	if err != nil {
		return "", nil, nil, err
	}
	if len(manifest.Files) == 0 {
		return "", nil, nil, fmt.Errorf("snapshot %s has no backup files", snapshotID)
	}

	file := manifest.Files[0]
	artifact, cleanup, fileWarnings, err := downloadMSSQLArtifact(instance, provider, file.BackupPath, filepath.Base(file.BackupPath), mssqlStored(file), expect)
	if err != nil {
		return "", nil, nil, err
	}
	return artifact, cleanup, append(warnings, fileWarnings...), nil
}

// mssqlStored is what a manifest entry says about a stored backup file. A
// database backup file is never volatile: any difference fails the check.
func mssqlStored(file backup.SnapshotFile) integrity.Stored {
	return integrity.Stored{Size: file.Size, SHA256: file.Checksum}
}

// downloadMSSQLArtifact downloads a remote backup artifact into the same
// SQL-Server-writable directory RunBackup writes into (D23b): RESTORE
// DATABASE/LOG and RESTORE VERIFYONLY are executed by the SQL Server
// service account, not the Breeze helper, exactly like BACKUP DATABASE/LOG
// (D23) — so a process-local staging directory (which resolves under
// C:\Windows\SystemTemp when the helper runs as SYSTEM) is the wrong place
// to put the file; the SQL Server service account can't open it there.
//
// The returned cleanup removes only the downloaded file, not a whole
// directory: the resolved directory is either SQL Server's own default
// backup directory or a shared Breeze staging directory, either of which
// other concurrent jobs may also be using.
//
// With an expectation the file is staged in that same directory under a
// private name, checked against want (integrity.CheckStoredBytes: exact size
// and SHA-256 when attested) and renamed to filename only when it passes; a
// file that fails is removed and never reaches its final name. Without one
// it is downloaded straight to its final name, as before.
func downloadMSSQLArtifact(instance string, provider providers.BackupProvider, remotePath, filename string, want integrity.Stored, expect *integrity.Expectation) (string, func(), []string, error) {
	if err := mssql.ValidateBackupArtifactPath(remotePath); err != nil {
		return "", nil, nil, err
	}
	if err := mssql.ValidateBackupArtifactName(filename); err != nil {
		return "", nil, nil, err
	}
	targetDir, err := resolveMSSQLRestoreTargetDir(instance)
	if err != nil {
		return "", nil, nil, fmt.Errorf("resolve restore target directory: %w", err)
	}
	localPath := filepath.Join(targetDir, filename)
	var warnings []string
	if expect.Present() {
		_, w, err := integrity.StageAndPublish(context.Background(), provider, remotePath, localPath, want, expect)
		if err != nil {
			return "", nil, nil, fmt.Errorf("backup file %s: %w", filename, err)
		}
		warnings = w
	} else if err := provider.Download(remotePath, localPath); err != nil {
		removeMssqlBackupFile(localPath)
		return "", nil, nil, err
	}

	return localPath, func() {
		removeMssqlBackupFile(localPath)
	}, warnings, nil
}

func mssqlSnapshotIDFromArtifactPath(artifactPath string) string {
	cleaned := path.Clean(strings.TrimSpace(artifactPath))
	if !strings.HasPrefix(cleaned, "snapshots/") {
		return ""
	}
	parts := strings.Split(cleaned, "/")
	if len(parts) < 2 || parts[1] == "" {
		return ""
	}
	return parts[1]
}

func newHypervSnapshotID(vmName string) string {
	slug := strings.ToLower(strings.TrimSpace(vmName))
	slug = strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z':
			return r
		case r >= '0' && r <= '9':
			return r
		default:
			return '-'
		}
	}, slug)
	slug = strings.Trim(slug, "-")
	if slug == "" {
		slug = "vm"
	}

	random := make([]byte, 4)
	if _, err := rand.Read(random); err != nil {
		return fmt.Sprintf("hyperv-%s-%d", slug, time.Now().UnixNano())
	}
	return fmt.Sprintf("hyperv-%s-%d-%x", slug, time.Now().Unix(), random)
}

// --- VM restore from backup + instant boot ---

func execVMRestoreFromBackup(parentCtx context.Context, payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		SnapshotID string `json:"snapshotId"`
		VMName     string `json:"vmName"`
		MemoryMB   int64  `json:"memoryMb"`
		CPUCount   int    `json:"cpuCount"`
		DiskSizeGB int64  `json:"diskSizeGb"`
		SwitchName string `json:"switchName"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid VM restore payload: " + err.Error())
	}
	expect, err := appRestoreIntegrity(payload, p.SnapshotID)
	if err != nil {
		return fail("VM restore: " + err.Error())
	}

	cfg := hyperv.VMRestoreFromBackupConfig{
		SnapshotID: p.SnapshotID,
		VMName:     p.VMName,
		MemoryMB:   p.MemoryMB,
		CPUCount:   p.CPUCount,
		DiskSizeGB: p.DiskSizeGB,
		SwitchName: p.SwitchName,
		Integrity:  expect,
	}

	ctx, cancel := context.WithTimeout(parentCtx, backupipc.VMRestoreFromBackupRunBudget)
	defer cancel()

	result, err := hypervRestoreAsVM(ctx, cfg, mgr.GetProvider(), nil)
	return marshalResult(result, err)
}

func execInstantBoot(parentCtx context.Context, payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		SnapshotID string `json:"snapshotId"`
		VMName     string `json:"vmName"`
		MemoryMB   int64  `json:"memoryMb"`
		CPUCount   int    `json:"cpuCount"`
		DiskSizeGB int64  `json:"diskSizeGb"`
		WorkDir    string `json:"workDir"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid instant boot payload: " + err.Error())
	}
	expect, err := appRestoreIntegrity(payload, p.SnapshotID)
	if err != nil {
		return fail("instant boot: " + err.Error())
	}

	cfg := hyperv.InstantBootConfig{
		SnapshotID: p.SnapshotID,
		VMName:     p.VMName,
		MemoryMB:   p.MemoryMB,
		CPUCount:   p.CPUCount,
		DiskSizeGB: p.DiskSizeGB,
		WorkDir:    p.WorkDir,
		Integrity:  expect,
	}

	ctx, cancel := context.WithTimeout(parentCtx, backupipc.VMInstantBootRunBudget)
	defer cancel()

	result, err := hypervInstantBoot(ctx, cfg, mgr.GetProvider(), nil)
	return marshalResult(result, err)
}

func execVMRestoreEstimate(payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult {
	var p struct {
		SnapshotID string `json:"snapshotId"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return fail("invalid VM estimate payload: " + err.Error())
	}
	if mgr == nil {
		return fail("backup not configured")
	}

	// Download just the manifest (lightweight) instead of all snapshot files.
	provider := mgr.GetProvider()
	manifestPath := fmt.Sprintf("snapshots/%s/manifest.json", p.SnapshotID)
	tmpFile, err := os.CreateTemp("", "manifest-*.json")
	if err != nil {
		return fail("failed to create temp file: " + err.Error())
	}
	defer os.Remove(tmpFile.Name())
	tmpFile.Close()

	if err := provider.Download(manifestPath, tmpFile.Name()); err != nil {
		return fail("failed to download manifest: " + err.Error())
	}

	data, err := os.ReadFile(tmpFile.Name())
	if err != nil {
		return fail("failed to read manifest: " + err.Error())
	}

	var snapshot backup.Snapshot
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return fail("failed to parse manifest: " + err.Error())
	}

	totalBytes := snapshot.Size
	diskGB := (totalBytes / (1024 * 1024 * 1024)) * 2 // 2x snapshot size for headroom
	if diskGB < 50 {
		diskGB = 50
	}

	estimate := bmr.VMEstimate{
		RecommendedMemoryMB: 4096,
		RecommendedCPU:      2,
		RequiredDiskGB:      diskGB,
		Platform:            runtime.GOOS,
	}

	return marshalResult(estimate, nil)
}
