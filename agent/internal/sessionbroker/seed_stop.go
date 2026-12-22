package sessionbroker

import (
	"encoding/json"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

func seedGrace(req backupipc.BackupCommandRequest) time.Duration {
	if req.CommandType != backupRunCommandType {
		return 0
	}
	var p struct {
		Seed *struct {
			StopPublishSeconds int `json:"stopPublishSeconds"`
		} `json:"seed"`
	}
	if json.Unmarshal(req.Payload, &p) != nil || p.Seed == nil {
		return 0
	}
	return time.Duration(min(900, max(1, p.Seed.StopPublishSeconds))) * time.Second
}

// StopSeedRuns requests early publication once per seed and returns the latest
// fixed drain deadline and whether any unrelated work still owns the helper.
// Use the same run registry as the crash and idle paths so queued runs count
// and a lost helper cannot leave a separate busy flag behind.
func (b *Broker) StopSeedRuns(now time.Time) (time.Time, bool) {
	return b.stopSeedRuns(now, true)
}

// StopSeedRunsForUpdate drains seeds without rewriting helper results as restarts.
func (b *Broker) StopSeedRunsForUpdate(now time.Time) (time.Time, bool) {
	return b.stopSeedRuns(now, false)
}

// HasSeedRuns observes the registry without requesting a stop during update back-off.
func (b *Broker) HasSeedRuns() bool {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return false
	}
	bh.mu.Lock()
	defer bh.mu.Unlock()
	for _, run := range bh.activeRuns {
		if run.seedGrace > 0 {
			return true
		}
	}
	return false
}

func (b *Broker) stopSeedRuns(now time.Time, restart bool) (until time.Time, ordinary bool) {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return
	}
	bh.mu.Lock()
	defer bh.mu.Unlock()
	for id, run := range bh.activeRuns {
		if run.seedGrace == 0 {
			ordinary = true
			continue
		}
		if run.seedUntil.IsZero() {
			run.seedUntil = now.Add(run.seedGrace)
			run.stoppedForRestart = run.stoppedForRestart || restart
			// A stop racing the request can reach the helper first. Send it
			// after writing the command in that case.
			if bh.session != nil && run.seedSent {
				go sendBackupStopForRestart(bh.session, id)
			}
		}
		if run.seedUntil.After(until) {
			until = run.seedUntil
		}
	}
	return
}

// A synchronous seed has no admission ack. Order its stop after the
// request write without holding the run lock during either IPC operation.
func (bh *backupHelper) sendSeedRun(session *Session, run *backupRun) (*ipc.Envelope, error) {
	id := run.req.CommandID
	wait, err := session.startCommand(id, backupipc.TypeBackupCommand, run.req)
	if err != nil {
		return nil, err
	}
	bh.mu.Lock()
	run.seedSent = true
	if bh.activeRuns[id] == run && !run.seedUntil.IsZero() {
		go sendBackupStopForRestart(session, id)
	}
	bh.mu.Unlock()
	return wait(run.timeout)
}
