package heartbeat

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/executor"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// A script that has not started can still be stopped, wherever it waits (#14985):
// for its record while the disk hangs, behind an earlier command, or in the queue
// of a full pool. The cancel says that it was stopped, and it never starts.

// scriptThatLeavesATrace is a run_script delivery, and how often it has run.
func scriptThatLeavesATrace(t *testing.T, session string) (cmd websocket.Command, runs func() int) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the script is for a unix shell")
	}
	trace := filepath.Join(t.TempDir(), "trace")
	cmd = websocket.Command{ID: uuid.NewString(), Type: tools.CmdRunScript, AgentSession: session,
		Payload:   map[string]any{"content": "echo ran >> '" + trace + "'", "language": "bash", "timeoutSeconds": 60},
		Reconcile: websocket.KnownReconcileOffer(true)}
	return cmd, func() int {
		raw, _ := os.ReadFile(trace)
		return strings.Count(string(raw), "ran")
	}
}

// waitingFor is the number of deliveries of id that are not decided on.
func (c *handledCommands) waitingFor(id string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if a := c.arriving[id]; a != nil {
		return a.deliveries
	}
	return 0
}

func (p *intakeAgentProcess) cancelScript(t *testing.T, id string) (cancelID, outcome string) {
	t.Helper()
	cancelID = uuid.NewString()
	res := p.HandleCommand(websocket.Command{ID: cancelID, Type: tools.CmdScriptCancel, Payload: map[string]any{"executionId": id}})
	body, _ := res.Result.(map[string]any)
	outcome, _ = body["outcome"].(string)
	if (outcome == "terminated") != (body["cancelled"] == true) {
		t.Fatalf("the answer contradicts itself: %+v", body)
	}
	return cancelID, outcome
}

func wantCancelled(t *testing.T, res websocket.CommandResult, by string) {
	t.Helper()
	if res.Status != "failed" || !res.Cancelled || res.CancelledByCommandID != by || res.ExitCode == 0 {
		t.Fatalf("the script's result is %+v, want it cancelled by %s", res, by)
	}
}

func TestCancelStopsAScriptThatWaitsForItsRecord(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, _ func(Command) *websocket.CommandResult) {
		p.executor = executor.New(nil)
		p.commandJournal.store.wait, p.commandJournal.store.recordWait = 100*time.Millisecond, 10*time.Minute
		script, runs := scriptThatLeavesATrace(t, p.commandJournal.Session())
		release := p.stall(t)
		results := make(chan websocket.CommandResult, 2)
		if strings.HasSuffix(t.Name(), "websocket") {
			for range 2 { // of any number of deliveries, none starts it
				go func() { results <- p.HandleCommand(script) }()
			}
			awaitCond(t, "both deliveries to wait", func() bool { return p.handled.waitingFor(script.ID) == 2 })
		} else {
			go p.takePolled([]Command{{ID: script.ID, Type: script.Type, Payload: script.Payload, session: script.AgentSession}})
			awaitCond(t, "the delivery to wait", func() bool { return p.handled.waitingFor(script.ID) == 1 })
		}

		by, outcome := p.cancelScript(t, script.ID)
		if outcome != "terminated" {
			t.Fatalf("outcome %q for a script that will never start", outcome)
		}
		if strings.HasSuffix(t.Name(), "websocket") {
			for range 2 {
				select { // at once: nobody waits for the record of a stopped script
				case res := <-results:
					wantCancelled(t, res, by)
				case <-time.After(hangs):
					t.Fatal("the stopped script still waits for its record")
				}
			}
		} else {
			awaitCond(t, "the script's own result", func() bool { return len(api.submitted(script.ID)) == 1 })
			wantCancelled(t, toWSCommandResult(script.ID, api.submitted(script.ID)[0]), by)
		}
		if _, again := p.cancelScript(t, script.ID); again != "terminated" {
			t.Fatalf("a second cancel says %q", again)
		}

		// The record that lands after all is closed, with that result.
		release()
		awaitCond(t, "the late record to be closed", func() bool {
			e, ok := p.store.Lookup(script.ID)
			return ok && e.State != cmdstore.StateAccepted
		})
		wantCancelled(t, p.HandleCommand(script), by)
		if n := runs(); n != 0 {
			t.Fatalf("the stopped script ran %d times", n)
		}
	})
}

func TestCancelStopsAScriptQueuedInAFullPool(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	script, runs := scriptThatLeavesATrace(t, "")
	busy, free := make(chan struct{}), make(chan struct{})
	p.pool.Submit(func() { close(busy); <-free })
	<-busy
	result := make(chan websocket.CommandResult, 1)
	go func() { result <- p.HandleCommand(script) }()
	awaitCond(t, "the script to be queued", func() bool { cmd, ok := p.handled.get(script.ID); return ok && !cmd.over })

	by, outcome := p.cancelScript(t, script.ID)
	if outcome != "terminated" {
		t.Fatalf("outcome %q for a script that will never start", outcome)
	}
	close(free)
	wantCancelled(t, <-result, by)
	if n := runs(); n != 0 {
		t.Fatalf("the stopped script ran %d times", n)
	}
}

// The answer stays what it was for everything else: a script this agent does not
// know, one that is over, and a command that is no script.
func TestCancelClaimsNoOtherStop(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	script, runs := scriptThatLeavesATrace(t, "")
	if res := p.HandleCommand(script); res.Status != "completed" || runs() != 1 {
		t.Fatalf("setup: %+v after %d runs", res, runs())
	}
	p.commandJournal.store.wait, p.commandJournal.store.recordWait = 100*time.Millisecond, 10*time.Minute
	p.stall(t)
	other := uuid.NewString()
	go p.HandleCommand(websocket.Command{ID: other, Type: deliveryTestType, AgentSession: p.commandJournal.Session(),
		Reconcile: websocket.KnownReconcileOffer(true)})
	awaitCond(t, "the other command to wait", func() bool { return p.handled.waitingFor(other) == 1 })
	for what, id := range map[string]string{"unknown": uuid.NewString(), "over": script.ID, "no script": other} {
		if _, outcome := p.cancelScript(t, id); outcome != "not_found" {
			t.Errorf("%s: outcome %q", what, outcome)
		}
	}
}
