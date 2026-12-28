package main

// backup_stop for Hyper-V runs. A scheduled run arrives with command id = job
// id, but the on-demand route and AI tool dispatch a fresh command id and put
// the job id in the payload (jobId / backupJobId; restoreJobId for a
// restore), while backup_stop names the job id. Each Hyper-V run is therefore
// tracked under its command id and reachable under its job ids too.

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/breeze-rmm/agent/internal/backupipc"
)

// alias makes alias cancel and join the run tracked as commandID, until
// release is called. It is a no-op (with a no-op release) when alias is
// empty, equals commandID, is already tracked, or commandID is not tracked.
// release removes only the alias, never the command, and is idempotent.
func (c *activeCommandCanceller) alias(alias, commandID string) (release func()) {
	noop := func() {}
	if alias == "" || alias == commandID {
		return noop
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, taken := c.cancels[alias]; taken {
		return noop
	}
	cancel, tracked := c.cancels[commandID]
	if !tracked {
		return noop
	}
	done := c.done[commandID]
	c.cancels[alias] = cancel
	c.done[alias] = done
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			// Only this alias: a later command tracked under the same id
			// keeps its own entries.
			if c.done[alias] == done {
				delete(c.cancels, alias)
				delete(c.done, alias)
			}
		})
	}
}

// hypervJobAliases returns the job ids a Hyper-V command's payload names.
func hypervJobAliases(payload json.RawMessage) []string {
	var ids struct {
		JobID        string `json:"jobId"`
		BackupJobID  string `json:"backupJobId"`
		RestoreJobID string `json:"restoreJobId"`
	}
	if err := json.Unmarshal(payload, &ids); err != nil {
		return nil
	}
	var out []string
	for _, id := range []string{ids.JobID, ids.BackupJobID, ids.RestoreJobID} {
		if id != "" {
			out = append(out, id)
		}
	}
	return out
}

// runTrackedHyperv runs a Hyper-V backup or restore on a context backup_stop
// can cancel, by command id or by any job id in its payload. A command the
// execution queue already tracks keeps the queue's context (track is
// re-entrant).
func runTrackedHyperv(req backupipc.BackupCommandRequest, c *activeCommandCanceller, run func(context.Context) backupipc.BackupCommandResult) backupipc.BackupCommandResult {
	ctx, cleanup := c.track(req.CommandID)
	defer cleanup()
	for _, id := range hypervJobAliases(req.Payload) {
		// alias registers now; its release runs when the run returns.
		defer c.alias(id, req.CommandID)()
	}
	return run(ctx)
}

// isHypervRunCommand reports whether command is a Hyper-V backup or restore,
// the commands backup_stop reaches by job id.
func isHypervRunCommand(command string) bool {
	return command == "hyperv_backup" || command == "hyperv_restore"
}

// hypervStoppedBeforeStart is the result of a Hyper-V command stopped while
// it waited for its turn: nothing ran, so nothing was exported, saved or
// downloaded. ok is false for any other command.
func hypervStoppedBeforeStart(req backupipc.BackupCommandRequest) (backupipc.BackupCommandResult, bool) {
	var p struct {
		VMName     string `json:"vmName"`
		SnapshotID string `json:"snapshotId"`
	}
	_ = json.Unmarshal(req.Payload, &p)
	switch req.CommandType {
	case "hyperv_backup":
		return fail(fmt.Sprintf("backup stopped: the Hyper-V export of VM %q was cancelled before it started", p.VMName)), true
	case "hyperv_restore":
		return fail(fmt.Sprintf("backup stopped: the Hyper-V restore of snapshot %q was cancelled before it started", p.SnapshotID)), true
	}
	return backupipc.BackupCommandResult{}, false
}
