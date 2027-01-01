package main

import (
	"github.com/breeze-rmm/agent/internal/updater"
	"github.com/breeze-rmm/agent/internal/watchdog"
)

// restorableAgentBinaryFn is the agent binary this watchdog may restore, or
// nil on a platform where it does not. A seam for tests.
var restorableAgentBinaryFn = restorableAgentBinary

// agentBinaryPathFn is the binary doUpdateAgent replaces. A seam for tests.
var agentBinaryPathFn = agentBinaryPath

// repairAgentBinary puts a backup in place of an agent binary that is missing
// or damaged, and journals what it did. A healthy binary is not journaled.
func repairAgentBinary(journal *watchdog.Journal) {
	bin := restorableAgentBinaryFn()
	if bin == nil {
		return
	}
	repair, err := bin.Repair()
	if repair.Problem == "" {
		return
	}
	fields := map[string]any{"path": bin.Path, "problem": repair.Problem}
	if len(repair.Rejected) > 0 {
		fields["rejected_backups"] = repair.Rejected
	}
	if err != nil {
		fields["error"] = err.Error()
		journal.Log(watchdog.LevelError, "recovery.agent_binary_restore_failed", fields)
		return
	}
	fields["backup"] = repair.Restored
	journal.Log(watchdog.LevelWarn, "recovery.agent_binary_restored", fields)
}

// restoreAgentBackup installs backup at path with the updater's own rollback,
// which checks who could have written the backup and sets owner and mode.
func restoreAgentBackup(path, backup string) error {
	return updater.New(&updater.Config{BinaryPath: path, BackupPath: backup}).Rollback()
}

// newAgentRecovery creates the recovery manager of the main loop. It repairs
// the agent binary before every request to start or restart the agent.
func newAgentRecovery(cfg watchdog.Config, journal *watchdog.Journal) *watchdog.RecoveryManager {
	recovery := watchdog.NewRecoveryManager(cfg.MaxRecoveryAttempts, cfg.RecoveryCooldown)
	recovery.SetBeforeService(func() { repairAgentBinary(journal) })
	return recovery
}
