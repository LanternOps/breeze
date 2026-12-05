package main

// Restore of a hyperv_checkpoint snapshot (#13125 W06). The manifest is
// validated canonically (hyperv.CheckpointManifest.Validate) before any of
// its paths reaches the filesystem or PowerShell.

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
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

// execHypervCheckpointRestore restores a hyperv_checkpoint snapshot.
func execHypervCheckpointRestore(ctx context.Context, p hypervRestoreParams, m *hyperv.CheckpointManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, warnings []string) backupipc.BackupCommandResult {
	if err := m.Validate(p.SnapshotID); err != nil {
		return fail(checkpointManifestRefusal(err))
	}
	if msg := checkpointNotRestorable(m); msg != "" {
		return fail(msg)
	}
	return fail("Hyper-V restore: restoring checkpoint snapshots is not available in this build; nothing was restored")
}
