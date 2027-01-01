package main

import (
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/updater"
	"github.com/breeze-rmm/agent/internal/watchdog"
)

func restorableAgentBinary() *watchdog.AgentBinary {
	path := agentBinaryPath()
	return &watchdog.AgentBinary{
		Path:        path,
		ServiceFile: "/etc/systemd/system/breeze-agent.service",
		Backups: []string{
			// Kept by the agent when it updates itself (heartbeat.doUpgrade).
			filepath.Join(config.GetDataDir(), updater.AgentBackupName),
			// Kept by this watchdog when it updates the agent (doUpdateAgent).
			path + ".bak",
		},
		Restore: func(backup string) error { return restoreAgentBackup(path, backup) },
	}
}
