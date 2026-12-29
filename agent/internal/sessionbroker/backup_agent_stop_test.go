package sessionbroker

import (
	"encoding/json"
	"errors"
	"runtime"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

// wantAgentStopText is the wire text, pinned literally: packages/shared
// backupFailureCategory.ts classifies it as cancelled / agent_restarted.
const wantAgentStopText = "backup stopped because the agent was updated or restarted; the next run continues from where this one stopped"

// #13804: a run that was executing when the agent itself stopped the backup
// helper (agent update, service stop, system shutdown) was reported as "backup
// helper exited unexpectedly", and the page showed "Agent problem" for what
// was an ordinary restart. It carries its own text now.
func TestBackupHelperDeath_ExecutingRun_StoppedByAgent_ReportsAgentStop(t *testing.T) {
	origGrace := backupHelperStopGrace
	backupHelperStopGrace = 10 * time.Millisecond
	defer func() { backupHelperStopGrace = origGrace }()

	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	rig.broker.StopBackupHelper()
	rig.killHelper(t)

	result := decodeBackupResult(t, rig.nextForwarded(t))
	if result.CommandID != "cmd-run-1" || result.Success {
		t.Fatalf("result = %+v, want a failure for cmd-run-1", result)
	}
	if result.Stderr != wantAgentStopText {
		t.Fatalf("Stderr = %q, want %q", result.Stderr, wantAgentStopText)
	}
	rig.expectNoForwarded(t)
	if n := rig.trackedRuns(); n != 0 {
		t.Fatalf("tracked runs = %d, want 0", n)
	}
}

// The forwarder's side of the same stop: the helper acks a started run and
// its session ends before the forwarding goroutine resumes, so the forward
// itself returns the run's terminal failure. With the agent stopping, that
// failure is the agent-stop text too. Single-threaded scheduling on a buffered
// pipe makes the forwarder lose the race to RecvLoop, as in
// TestBackupHelperDeath_TerminalResultThenDeathDuringForward_NoContradiction;
// every iteration still checks whichever path reported, exactly once.
func TestBackupHelperDeath_AckThenDeathWhileAgentStopping_ReportsAgentStop(t *testing.T) {
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))

	forwarderReports := 0
	for i := range 30 {
		rig := newBufferedBackupDeathRig(t)
		rig.broker.mu.RLock()
		bh := rig.broker.backup
		rig.broker.mu.RUnlock()
		bh.mu.Lock()
		bh.stopping = true
		bh.mu.Unlock()

		go func() {
			env, err := rig.helper.Recv()
			if err != nil {
				return
			}
			var req backupipc.BackupCommandRequest
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				return
			}
			ack := backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"started":true}`}
			_ = rig.helper.SendTyped(env.ID, backupipc.TypeBackupResult, ack)
			_ = rig.helper.Close()
		}()

		_, err := rig.broker.ForwardBackupCommand("cmd-race", "backup_run", nil, backupDeathWait, true)

		select {
		case <-rig.disconnected:
		case <-time.After(backupDeathWait):
			t.Fatal("timed out waiting for the session teardown to complete")
		}

		if err != nil {
			terminal, ok := errors.AsType[*backupRunTerminalError](err)
			if !ok {
				t.Fatalf("iteration %d: forward failed with a non-terminal error: %v", i, err)
			}
			if terminal.msg != wantAgentStopText {
				t.Fatalf("iteration %d: forward's terminal error = %q, want %q", i, terminal.msg, wantAgentStopText)
			}
			rig.expectNoForwarded(t)
			forwarderReports++
			continue
		}
		if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != wantAgentStopText {
			t.Fatalf("iteration %d: reported Stderr = %q, want %q", i, got, wantAgentStopText)
		}
		rig.expectNoForwarded(t)
	}
	if forwarderReports == 0 {
		t.Fatal("the forwarder never reported the run: this test did not exercise forwardTrackedBackupRun's doomed-run path")
	}
}

// A helper that dies while the agent keeps running is still a crash, reported
// with the text it always had (TestBackupHelperDeath_ActiveRun_ReportsTerminalFailure
// pins the same for the plain case). A queued run during the agent's stop keeps
// its never-started report (TestBackupHelperDeath_QueuedRun_DuringShutdown_FailsWithoutRespawn).
func TestBackupHelperDeath_ExecutingRun_HelperExitsOnItsOwn_KeepsCrashText(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	rig.killHelper(t)

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != "backup helper exited unexpectedly" {
		t.Fatalf("Stderr = %q, want the crash text", got)
	}
}

// sendStoppingNotice plays breeze-backup's shutdown-signal path: the notice
// that it is exiting on a shutdown signal, sent on the IPC connection ahead of
// its exit (cmd/breeze-backup/main.go announceShutdownSignal).
func (r *backupDeathRig) sendStoppingNotice(t *testing.T) {
	t.Helper()
	if err := r.helper.SendTyped("stopping", backupHelperStoppingType, map[string]string{"reason": "signal"}); err != nil {
		t.Fatalf("send stopping notice: %v", err)
	}
}

func stopBackupHelperFast(t *testing.T, b *Broker) {
	t.Helper()
	origGrace := backupHelperStopGrace
	backupHelperStopGrace = 10 * time.Millisecond
	defer func() { backupHelperStopGrace = origGrace }()
	b.StopBackupHelper()
}

// #13804 review: on a reboot or service stop the OS signals the helper too,
// and it can exit cleanly BEFORE the agent's own stop sets `stopping`. That run
// was still reported as a crash. The helper's notice, read on the same ordered
// connection ahead of its EOF, decides it whichever way the two events race.
func TestBackupHelperDeath_SignalledExitBeforeAgentStop_ReportsAgentStop(t *testing.T) {
	rig := newBufferedBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	rig.sendStoppingNotice(t)
	rig.killHelper(t)
	stopBackupHelperFast(t, rig.broker) // the agent's stop lands after the helper is gone

	result := decodeBackupResult(t, rig.nextForwarded(t))
	if result.CommandID != "cmd-run-1" || result.Stderr != wantAgentStopText {
		t.Fatalf("result = %+v, want cmd-run-1 failed with %q", result, wantAgentStopText)
	}
	rig.expectNoForwarded(t)
}

// The other ordering: the agent's stop has begun, then the helper announces its
// signalled exit and goes. Same text.
func TestBackupHelperDeath_AgentStopThenSignalledExit_ReportsAgentStop(t *testing.T) {
	setStopTimes(t, backupDeathWait, backupDeathWait)
	rig := newBufferedBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	stopped := make(chan struct{})
	go func() { defer close(stopped); rig.broker.StopBackupHelper() }()
	bh := rig.broker.backup
	for stopping := false; !stopping; time.Sleep(time.Millisecond) {
		bh.mu.Lock()
		stopping = bh.stopping
		bh.mu.Unlock()
	}
	rig.sendStoppingNotice(t) // while the agent still waits for the run
	rig.killHelper(t)
	<-stopped
	if !rig.session.backupHelperStopSignalled.Load() {
		t.Fatal("the notice was not read")
	}

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != wantAgentStopText {
		t.Fatalf("Stderr = %q, want %q", got, wantAgentStopText)
	}
	rig.expectNoForwarded(t)
}

// A helper that is killed, crashes or is OOM-killed sends no notice, and with
// the agent still running that stays a crash.
func TestBackupHelperDeath_KilledWithoutNotice_KeepsCrashText(t *testing.T) {
	rig := newBufferedBackupDeathRig(t)
	rig.startAsyncRun(t, "cmd-run-1", true)

	rig.killHelper(t)

	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != backupHelperDiedError {
		t.Fatalf("Stderr = %q, want %q", got, backupHelperDiedError)
	}
}

// Only the backup helper's own session can mark its exit as signalled: the
// notice from a session without the backup scope is dropped.
func TestBackupHelperStoppingNotice_WithoutBackupScope_IsIgnored(t *testing.T) {
	s := &Session{SessionID: "user-helper", AllowedScopes: []string{"notify"}, done: make(chan struct{})}
	b := &Broker{sessions: make(map[string]*Session), byIdentity: make(map[string][]*Session)}

	b.dispatchHelperMessage(s, &ipc.Envelope{ID: "x", Type: backupHelperStoppingType})

	if s.backupHelperStopSignalled.Load() {
		t.Fatal("a session without the backup scope marked a backup helper exit as signalled")
	}
}
