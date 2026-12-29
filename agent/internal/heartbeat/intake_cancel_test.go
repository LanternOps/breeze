package heartbeat

import (
	"math/rand/v2"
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
				p.background(func() { results <- p.HandleCommand(script) })
			}
			awaitCond(t, "both deliveries to wait", func() bool { return p.handled.waitingFor(script.ID) == 2 })
		} else {
			p.background(func() {
				p.takePolled([]Command{{ID: script.ID, Type: script.Type, Payload: script.Payload, session: script.AgentSession}})
			})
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
	p.background(func() { result <- p.HandleCommand(script) })
	awaitCond(t, "the script to be queued", func() bool { cmd, ok := p.handled.get(script.ID); return ok && !cmd.over })

	by, outcome := p.cancelScript(t, script.ID)
	if outcome != "terminated" {
		t.Fatalf("outcome %q for a script that will never start", outcome)
	}
	if _, again := p.cancelScript(t, script.ID); again != "terminated" { // the first one stays named
		t.Fatalf("a second cancel says %q", again)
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
	p.background(func() {
		p.HandleCommand(websocket.Command{ID: other, Type: deliveryTestType, AgentSession: p.commandJournal.Session(),
			Reconcile: websocket.KnownReconcileOffer(true)})
	})
	awaitCond(t, "the other command to wait", func() bool { return p.handled.waitingFor(other) == 1 })
	for what, id := range map[string]string{"unknown": uuid.NewString(), "over": script.ID, "no script": other} {
		if _, outcome := p.cancelScript(t, id); outcome != "not_found" {
			t.Errorf("%s: outcome %q", what, outcome)
		}
	}
}

// The agent gave the script up before. That is over with its re-send.
func TestCancelStopsAReSendThatWaitsForItsRecord(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	p.executor = executor.New(nil)
	script, runs := scriptThatLeavesATrace(t, "")
	req := newRequest(script.Type, script.ID)
	wantStates(t, api.ask(t, req), neverAccepted)

	p.commandJournal.store.wait, p.commandJournal.store.recordWait = 100*time.Millisecond, 10*time.Minute
	release := p.stall(t)
	script.RedeliveryOf = req.RequestID
	result := make(chan websocket.CommandResult, 1)
	p.background(func() { result <- p.deliver(script) })
	awaitCond(t, "the re-send to wait", func() bool { return p.handled.waitingFor(script.ID) == 1 })
	_, outcome := p.cancelScript(t, script.ID)
	release()
	res := <-result
	if outcome != "terminated" || runs() != 0 {
		t.Fatalf("cancel of a re-send that waits for its record: %q; the script then ran %d times, result %q cancelled=%v",
			outcome, runs(), res.Status, res.Cancelled)
	}
}

// A script whose result is stored has run, whatever still waits for a record.
func TestCancelOfASecondDeliveryDoesNotDenyTheRun(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	script, _ := scriptThatLeavesATrace(t, "")
	mustPut(t, p.resultOutbox, testResult(script.ID)) // it ran in an earlier process
	p.commandJournal.store.patient()
	release := p.stall(t)
	result := make(chan websocket.CommandResult, 1)
	p.background(func() { result <- p.HandleCommand(script) })
	awaitCond(t, "the second delivery to wait", func() bool { return p.handled.waitingFor(script.ID) == 1 })
	_, outcome := p.cancelScript(t, script.ID)
	release()
	res := <-result
	if outcome == "terminated" {
		t.Fatalf("cancel says %q, but the script had run: its result is %q, cancelled=%v", outcome, res.Status, res.Cancelled)
	}
}

// A script is given up for a reconcile request, and cancelled, while its delivery
// is on its way in. Whichever comes first, it does not run, and if the cancel says
// that it was stopped, its result says so too.
func TestCancelMeetsAScriptThatIsGivenUp(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	stopped := 0
	for range 200 {
		script, runs := scriptThatLeavesATrace(t, p.commandJournal.Session())
		waits, goOn := make(chan struct{}), make(chan struct{})
		p.store.hook(func(call, id string) error {
			if call == "Intake" && id == script.ID {
				close(waits)
				<-goOn
			}
			return nil
		}, nil)
		result := make(chan websocket.CommandResult, 1)
		p.background(func() { result <- p.HandleCommand(script) })
		<-waits
		if _, err := p.store.Disown(script.ID, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		close(goOn)
		by := uuid.NewString()
		time.Sleep(rand.N(50 * time.Microsecond))
		claimed := p.handled.cancel(script.ID, by)
		if res := <-result; claimed {
			stopped++
			wantCancelled(t, res, by)
		}
		if runs() != 0 {
			t.Fatal("it ran")
		}
	}
	t.Logf("stopped by the cancel: %d of 200", stopped)
}

// One that runs is killed, as before: it is not a script that waits.
func TestCancelKillsAScriptThatRuns(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	script, _ := scriptThatLeavesATrace(t, "")
	script.Payload["content"] = "for _ in $(seq 1 3000); do sleep 0.1; done"
	script.Payload["timeoutSeconds"] = 300
	result := make(chan websocket.CommandResult, 1)
	p.background(func() { result <- p.HandleCommand(script) })
	awaitCond(t, "the script to run", func() bool { return len(p.executor.ListRunning()) == 1 })
	by, outcome := p.cancelScript(t, script.ID)
	if outcome != "terminated" || len(p.executor.ListRunning()) != 0 {
		t.Fatalf("outcome %q, and still running: %v", outcome, p.executor.ListRunning())
	}
	wantCancelled(t, <-result, by)
}

// A stopped script is answered at once, whatever it was waiting for.
func TestCancelledScriptWaitsForNothingElse(t *testing.T) {
	answeredAtOnce := func(t *testing.T, p *intakeAgentProcess, script websocket.Command) {
		t.Helper()
		result := make(chan websocket.CommandResult, 1)
		p.background(func() { result <- p.HandleCommand(script) })
		awaitCond(t, "the script to wait", func() bool { return p.handled.waitingFor(script.ID) == 1 })
		time.Sleep(300 * time.Millisecond) // past its own record, or the lack of one
		by, outcome := p.cancelScript(t, script.ID)
		if outcome != "terminated" {
			t.Fatalf("outcome %q", outcome)
		}
		select {
		case res := <-result:
			wantCancelled(t, res, by)
		case <-time.After(hangs):
			t.Fatal("the stopped script still waits")
		}
	}
	t.Run("its turn", func(t *testing.T) {
		p, _ := startConnected(t)
		p.executor = executor.New(nil)
		p.commandJournal.store.wait, p.commandJournal.store.recordWait = 100*time.Millisecond, 10*time.Minute
		session := p.commandJournal.Session()
		p.stall(t)
		p.arrive(t, "websocket", uuid.NewString(), deliveryTestType, session)
		script, _ := scriptThatLeavesATrace(t, "")
		answeredAtOnce(t, p, script)
	})
	t.Run("the welcome", func(t *testing.T) {
		api := newSlowWelcome(t)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.executor = executor.New(nil)
		p.commandJournal.store.patient()
		p.store.hook(storeFull, nil)
		script, _ := scriptThatLeavesATrace(t, p.commandJournal.Session())
		offers := make(chan *websocket.ReconcileOffer, 1)
		ws := newDeliveryClientFor(p.Heartbeat, api.URL, func(cmd websocket.Command) websocket.CommandResult {
			offers <- cmd.Reconcile
			return websocket.CommandResult{Status: "duplicate"}
		})
		go ws.Start()
		t.Cleanup(ws.Stop)
		awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
		api.write(t, map[string]any{"id": "any", "type": "any"})
		script.Reconcile = <-offers // open: this connection has had no welcome
		answeredAtOnce(t, p, script)
	})
}
