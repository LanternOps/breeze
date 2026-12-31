package sessionbroker

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

// #13812: before a patch reboot the agent stops a running backup with the
// job-targeted backup_stop, and the run's end is recorded with the #13804
// agent-restart text rather than as a plain cancel or a crash.

// recvBackupStop reads the next command the agent sent the helper and checks
// it is a backup_stop naming jobID.
func (r *backupDeathRig) recvBackupStop(t *testing.T, jobID string) *ipc.Envelope {
	t.Helper()
	type recvd struct {
		env *ipc.Envelope
		err error
	}
	ch := make(chan recvd, 1)
	go func() {
		env, err := r.helper.Recv()
		ch <- recvd{env, err}
	}()
	var got recvd
	select {
	case got = <-ch:
	case <-time.After(backupDeathWait):
		t.Fatal("timed out waiting for the agent's backup_stop")
	}
	if got.err != nil {
		t.Fatalf("helper recv: %v", got.err)
	}
	var req backupipc.BackupCommandRequest
	if err := json.Unmarshal(got.env.Payload, &req); err != nil {
		t.Fatalf("unmarshal request: %v", err)
	}
	if req.CommandType != "backup_stop" {
		t.Fatalf("command type = %q, want backup_stop", req.CommandType)
	}
	var payload struct {
		JobID string `json:"jobId"`
	}
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		t.Fatalf("unmarshal backup_stop payload: %v", err)
	}
	if payload.JobID != jobID {
		t.Fatalf("backup_stop jobId = %q, want %q (job-targeted)", payload.JobID, jobID)
	}
	return got.env
}

// replyStopped answers the backup_stop the way breeze-backup's targeted stop
// does once the run has unwound.
func (r *backupDeathRig) replyStopped(t *testing.T, stopEnv *ipc.Envelope) {
	t.Helper()
	var req backupipc.BackupCommandRequest
	_ = json.Unmarshal(stopEnv.Payload, &req)
	reply := backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"stopped":true,"drained":true}`}
	if err := r.helper.SendTyped(stopEnv.ID, backupipc.TypeBackupResult, reply); err != nil {
		t.Fatalf("send backup_stop reply: %v", err)
	}
}

// sendTerminal plays the helper's unsolicited terminal result for a run.
func (r *backupDeathRig) sendTerminal(t *testing.T, commandID, stderr string) {
	t.Helper()
	result := backupipc.BackupCommandResult{CommandID: commandID, Success: false, Stderr: stderr}
	if err := r.helper.SendTyped(commandID+"-final", backupipc.TypeBackupResult, result); err != nil {
		t.Fatalf("send terminal result: %v", err)
	}
}

func TestStopBackupRunsForRestart_StopsEachRunAndRecordsTheRestart(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	if n := rig.broker.StopBackupRunsForRestart(); n != 1 {
		t.Fatalf("StopBackupRunsForRestart() = %d, want 1 run asked to stop", n)
	}
	stopEnv := rig.recvBackupStop(t, "cmd-run-1")
	// The helper's cancelled run reports its plain stop, then the stop replies.
	rig.sendTerminal(t, "cmd-run-1", "backup stopped")
	rig.replyStopped(t, stopEnv)

	result := decodeBackupResult(t, rig.nextForwarded(t))
	if result.CommandID != "cmd-run-1" || result.Success {
		t.Fatalf("result = %+v, want a failure for cmd-run-1", result)
	}
	if result.Stderr != wantAgentStopText {
		t.Fatalf("Stderr = %q, want the agent-restart text %q", result.Stderr, wantAgentStopText)
	}
	if n := rig.trackedRuns(); n != 0 {
		t.Fatalf("tracked runs = %d, want 0 once the run reported", n)
	}
}

// A Hyper-V run's own stop text keeps its detail after the restart lead.
func TestStopBackupRunsForRestart_KeepsTheHelpersDetail(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-hv", true)
	rig.broker.StopBackupRunsForRestart()
	stopEnv := rig.recvBackupStop(t, "cmd-hv")
	detail := `backup stopped: the Hyper-V export of VM "app01" was cancelled; the partial export was removed`
	rig.sendTerminal(t, "cmd-hv", detail)
	rig.replyStopped(t, stopEnv)

	got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr
	if got != wantAgentStopText+" ("+detail+")" {
		t.Fatalf("Stderr = %q", got)
	}
}

// A run that finished or failed on its own while the stop was in flight keeps
// its own result.
func TestStopBackupRunsForRestart_OtherOutcomesUnchanged(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)
	rig.broker.StopBackupRunsForRestart()
	stopEnv := rig.recvBackupStop(t, "cmd-run-1")
	rig.sendTerminal(t, "cmd-run-1", "storage unreachable: connection refused")
	rig.replyStopped(t, stopEnv)

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != "storage unreachable: connection refused" {
		t.Fatalf("Stderr = %q, a failure that is not the stop must keep its text", got)
	}
}

// A stop the operator sent (not the restart) keeps the plain stop text.
func TestBackupStoppedWithoutRestart_KeepsPlainText(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)
	rig.sendTerminal(t, "cmd-run-1", "backup stopped")

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != "backup stopped" {
		t.Fatalf("Stderr = %q, want the plain stop text", got)
	}
}

// The helper did not drain and the restart killed it with no notice: the run
// was still ended by the restart, not by a crash.
func TestStopBackupRunsForRestart_HelperKilledBeforeDrain_ReportsAgentStop(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)
	rig.broker.StopBackupRunsForRestart()
	rig.recvBackupStop(t, "cmd-run-1")
	rig.killHelper(t)

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != wantAgentStopText {
		t.Fatalf("Stderr = %q, want %q", got, wantAgentStopText)
	}
}

func TestStopBackupRunsForRestart_NoHelperIsANoop(t *testing.T) {
	b := &Broker{sessions: make(map[string]*Session), byIdentity: make(map[string][]*Session)}
	if n := b.StopBackupRunsForRestart(); n != 0 {
		t.Fatalf("StopBackupRunsForRestart() = %d with no helper, want 0", n)
	}
}

// A queued run stopped for a restart is not re-sent to a fresh helper when the
// restart takes its helper down: it fails as never started, by the agent.
func TestStopBackupRunsForRestart_QueuedRunIsNotResent(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.forwardQueueAsync(t, rig.helper, "cmd-queued", ackQueued, nil)
	rig.broker.StopBackupRunsForRestart()
	rig.recvBackupStop(t, "cmd-queued")
	rig.killHelper(t)

	got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr
	if got != backupRunNeverStarted("the agent stopped the backup helper while the run was queued") {
		t.Fatalf("Stderr = %q, want the never-started text for an agent stop", got)
	}
	if n := rig.trackedRuns(); n != 0 {
		t.Fatalf("tracked runs = %d: the queued run was kept for a re-send", n)
	}
}
