package sessionbroker

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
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
// failure is the agent-stop text too. Whichever goroutine wins the race, every
// report of the run must carry it.
func TestBackupHelperDeath_AckThenDeathWhileAgentStopping_ReportsAgentStop(t *testing.T) {
	for i := 0; i < 30; i++ {
		rig := newBackupDeathRig(t)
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
		if terminal, ok := errors.AsType[*backupRunTerminalError](err); ok && terminal.msg != wantAgentStopText {
			t.Fatalf("iteration %d: forward's terminal error = %q, want %q", i, terminal.msg, wantAgentStopText)
		}

		select {
		case <-rig.disconnected:
		case <-time.After(backupDeathWait):
			t.Fatal("timed out waiting for the session teardown to complete")
		}
		for {
			select {
			case env := <-rig.forwarded:
				if got := decodeBackupResult(t, env).Stderr; got != wantAgentStopText {
					t.Fatalf("iteration %d: reported Stderr = %q, want %q", i, got, wantAgentStopText)
				}
				continue
			default:
			}
			break
		}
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
