package main

// Restore of a hyperv_checkpoint snapshot (#13125 W06). The manifest is
// validated canonically (hyperv.CheckpointManifest.Validate) before any of
// its paths reaches the filesystem or PowerShell.

import (
	"context"
	"encoding/json"
	"fmt"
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

// execHypervCheckpointRestore restores a hyperv_checkpoint snapshot.
func execHypervCheckpointRestore(ctx context.Context, p hypervRestoreParams, m *hyperv.CheckpointManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, warnings []string) backupipc.BackupCommandResult {
	if err := m.Validate(p.SnapshotID); err != nil {
		return fail(checkpointManifestRefusal(err))
	}
	return fail("Hyper-V restore: restoring checkpoint snapshots is not available in this build; nothing was restored")
}
