package heartbeat

// rebootBackupGate is the backup helper as the reboot manager sees it
// (#13812): a restart the agent starts waits for, then stops, a running
// backup instead of killing it mid-run (patching/reboot_backup_gate.go).
type rebootBackupGate struct{ h *Heartbeat }

// BackupIdle is the idle signal the self-update path uses before it replaces
// the helper (backupHelperIdle), asked on every restart. It stops an idle
// helper as a side effect, which is harmless here: the machine is about to go
// down, and a later backup spawns the helper again.
func (g rebootBackupGate) BackupIdle() bool {
	// A seed can have cleared its last admission check just before the
	// schedule, with the broker still about to record it.
	return g.h.seedForwarding.Load() == 0 && g.h.backupHelperIdle()
}

// StopBackupsForRestart sends the job-targeted backup_stop for every run in
// flight and returns without waiting; the reboot manager bounds the drain.
func (g rebootBackupGate) StopBackupsForRestart() {
	stop := g.h.backupStopForRestart
	if stop == nil && g.h.sessionBroker != nil {
		stop = g.h.sessionBroker.StopBackupRunsForRestart
	}
	if stop == nil {
		log.Warn("a restart wanted to stop a running backup, but there is no backup helper to ask; restarting after the bounded wait")
		return
	}
	if n := stop(); n == 0 {
		log.Warn("a restart asked the backup helper to stop its runs, but it is tracking none; restarting after the bounded wait")
	} else {
		log.Info("asked the backup helper to stop its runs for a restart", "runs", n)
	}
}

// wireRebootBackupGate puts the backup gate in front of the reboot manager's
// OS invocation.
func (h *Heartbeat) wireRebootBackupGate() {
	if h.rebootMgr == nil {
		return
	}
	h.rebootMgr.SetBackupGate(rebootBackupGate{h: h})
}
