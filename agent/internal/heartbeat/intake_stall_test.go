package heartbeat

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/executor"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// A command store that waits for a disk which does not answer. The real one
// holds its lock across the write, so every call but Identity waits then. (With
// the real lock and a hanging fsync: intake_faults_test.go.)

// stall makes every call to p's store hang until release is called.
func (p *intakeAgentProcess) stall(t *testing.T) (release func()) {
	t.Helper()
	resume, released := make(chan struct{}), false
	p.store.hook(func(string, string) error { <-resume; return nil }, nil)
	release = func() {
		if !released {
			released = true
			p.store.hook(nil, nil)
			close(resume)
		}
	}
	t.Cleanup(release)
	return release
}

func within(t *testing.T, limit time.Duration, what string, run func()) {
	t.Helper()
	withinOn(t, func(run func()) { go run() }, limit, what, run)
}

// within is the same for a run that hands p a command: see background.
func (p *intakeAgentProcess) within(t *testing.T, limit time.Duration, what string, run func()) {
	t.Helper()
	withinOn(t, p.background, limit, what, run)
}

func withinOn(t *testing.T, start func(func()), limit time.Duration, what string, run func()) {
	t.Helper()
	done := make(chan struct{})
	start(func() { defer close(done); run() })
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatalf("%s waits for the disk", what)
	}
}

func TestStalledStoreStopsNeitherThePumpNorAReconnectNorAStop(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	unanswered := uuid.NewString()
	mustPut(t, p.resultOutbox, testResult(unanswered))
	ws := connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the stored result", func() bool { return len(api.framesFor(unanswered)) == 1 })

	release := p.stall(t)
	waiting := uuid.NewString()
	api.write(t, map[string]any{"id": waiting, "type": deliveryTestType})
	// The ack is recorded in the store as well.
	api.write(t, map[string]any{"type": "ack", "commandId": unanswered})
	if !probeReadPump(t, api) {
		t.Fatal("no frame is read while a command waits to be recorded")
	}
	within(t, hangs, "the session's name", func() { p.commandJournal.Session() })
	api.dropConnection()
	awaitCond(t, "a new connection while the disk hangs", func() bool { return api.connections() == 2 })
	if !probeReadPump(t, api) {
		t.Fatal("the new connection reads nothing")
	}
	p.wantRuns(t, waiting, 0)

	within(t, hangs, "the websocket's stop", ws.Stop)
	within(t, hangs, "letting go of the store", p.commandJournal.CloseStore)
	release()
	awaitCond(t, "the command to be refused after all", func() bool { return p.resultOutbox.has(waiting) })
	p.wantRuns(t, waiting, 0)
	<-ws.UndeliveredStored()
}

// The wait of the heartbeat for its commands is bounded, and a beat that finds
// the last one's commands still waiting does not add to it.
func TestStalledStoreDoesNotHoldUpTheHeartbeat(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.patient()
	release := p.stall(t)
	id := uuid.NewString()
	p.within(t, hangs, "the heartbeat", func() {
		p.takePolled([]Command{{ID: id, Type: deliveryTestType}})
	})
	p.wantRuns(t, id, 0)
	release()
	awaitCond(t, "the command to run once it is recorded", func() bool { return p.runs.of(id) == 1 })
}

// A command does not wait for ever. The server gets an answer, the command
// never runs, and the record that lands in the end does not read as a command
// that is still running.
func TestCommandThatCannotBeRecordedInTimeIsRefused(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		session := p.commandJournal.Session()
		// The stuck disk is noticed before the command gives up on it.
		p.commandJournal.store.wait, p.commandJournal.store.recordWait = 3*time.Second, 4*time.Second
		release := p.stall(t)
		refused, asBefore, resend := uuid.NewString(), uuid.NewString(), uuid.NewString()
		res := deliver(Command{ID: refused, session: session})
		if res == nil || !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v", res)
		}
		if got := p.commandJournal.Session(); got != "" {
			t.Fatalf("the server is still told session %q", got)
		}

		// The next command does not wait its turn behind the same disk.
		p.within(t, 3*time.Second, "a second command", func() {
			cmd := Command{ID: asBefore, Type: deliveryTestType}
			if got := p.admit(&cmd); got != admitted {
				t.Errorf("%v, %+v; want it to run without a record", got, cmd)
			}
			again := Command{ID: refused, Type: deliveryTestType}
			if got := p.admit(&again); got != duplicate {
				t.Errorf("a second delivery of the refused command: %v", got)
			}
			bound := Command{ID: resend, Type: deliveryTestType, RedeliveryOf: uuid.NewString()}
			if got := p.admit(&bound); got != ignored {
				t.Errorf("a re-send nobody can check: %v", got)
			}
		})

		release()
		awaitCond(t, "the late record to be closed", func() bool {
			e, _ := p.store.Lookup(refused)
			return isClosed(e)
		})
		p.wantRuns(t, refused, 0)
		// The other one was taken on, and is recorded as such.
		awaitCond(t, "its late record", func() bool { _, ok := p.store.Lookup(asBefore); return ok })
		if got := p.store.Unfinished(); len(got) != 1 || got[0].ID != asBefore {
			t.Fatalf("a restart would report %v as interrupted, want %s", got, asBefore)
		}
	})
}

// Of two deliveries of one id, one waits for the disk and is given up on, the
// other comes when the store does not even take questions. Neither path may run
// it a second time, and the server hears of one outcome.
func TestSameIdWhileTheStoreStallsRunsAtMostOnce(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.setWait(50 * time.Millisecond)
	for range 20 {
		release := p.stall(t)
		id := uuid.NewString()
		inRandomOrder(
			func() {
				p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}))
			},
			func() { p.takePolled([]Command{{ID: id, Type: deliveryTestType}}) },
			func() { time.Sleep(60 * time.Millisecond); release() },
		)
		awaitCond(t, "the command to run", func() bool { return p.runs.of(id) >= 1 })
		p.drainPool(t)
		p.wantRuns(t, id, 1)
		awaitCond(t, "the record to be closed", func() bool {
			e, ok := p.store.Lookup(id)
			return !ok || e.State != cmdstore.StateAccepted
		})
	}
}

// The store opens while the agent starts. A disk that does not answer then
// costs the store, not the start, and the next process can have it.
func TestStoreThatDoesNotOpenInTimeIsLetGo(t *testing.T) {
	root := t.TempDir()
	o := outboxOf(filepath.Join(root, "outbox"), intakeAgent)
	entered, hang := make(chan struct{}), make(chan struct{})
	var guard *storeGuard
	within(t, hangs, "the start", func() {
		guard, _ = openCommandStore(o, 50*time.Millisecond, func() []cmdstore.ImportEntry { close(entered); <-hang; return nil }, func() {})
	})
	if guard != nil {
		t.Fatal("got a store that is not open")
	}
	if guard.Session() != "" {
		t.Fatal("a session without a store")
	}
	<-entered // with the lock
	if _, _, err := cmdstore.Open(root, intakeAgent, cmdstore.Options{}); err == nil {
		t.Fatal("setup: the store is not held")
	}
	close(hang)
	awaitCond(t, "the store to be let go", func() bool {
		s, _, err := cmdstore.Open(root, intakeAgent, cmdstore.Options{})
		if err != nil {
			return false
		}
		return s.Close() == nil
	})
}

// The heartbeat's own stop closes the store, within a bound.
func TestStopClosesTheStore(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.stopChan = make(chan struct{})
	p.tunnelMgr = nil
	p.SetWebSocketClient(websocket.New(&websocket.Config{ServerURL: api.URL, AgentID: "a", AuthToken: secmem.NewSecureString("t")}, p.HandleCommand))
	within(t, hangs, "Stop", p.Stop)
	// Stop waits for a slow close only so long; it goes on without it.
	awaitCond(t, "the store to be let go", func() bool {
		s, _, err := cmdstore.Open(p.root, intakeAgent, cmdstore.Options{})
		return err == nil && s.Close() == nil
	})
}

// The store can stop answering at the end of a command as well. The command's
// result, which is on disk already, goes out, the worker is free for the next
// command, and that one is not refused.
func TestStoreThatStallsAtTheEndOfACommand(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		p.commandJournal.store.wait = 500 * time.Millisecond
		resume := make(chan struct{})
		p.store.hook(func(call, _ string) error {
			if call == "Finish" {
				<-resume
			}
			return nil
		}, nil)
		first := uuid.NewString()
		if res := deliver(Command{ID: first, session: p.commandJournal.Session()}); res == nil || res.Status != "completed" {
			t.Fatalf("answered %+v", res)
		}
		second := uuid.NewString()
		p.within(t, hangs, "the next command", func() {
			if res := deliver(Command{ID: second}); res == nil || res.Status != "completed" {
				t.Errorf("answered %+v", res)
			}
		})
		if got := p.commandJournal.Session(); got != "" {
			t.Fatalf("the server is still told session %q", got)
		}
		p.wantRuns(t, first, 1)
		p.wantRuns(t, second, 1)
		close(resume)
		awaitCond(t, "both records", func() bool {
			a, _ := p.store.Lookup(first)
			b, _ := p.store.Lookup(second)
			return a.State == cmdstore.StateAcked && (b.State == cmdstore.StateAcked || b.State == cmdstore.StateFinished)
		})
	})
}

// The in-flight files are on the same disk as the store. A worker that hangs in
// one of them must not keep a command waiting that is there to stop other work.
func TestLifecycleCommandsDoNotWaitForTheInFlightFiles(t *testing.T) {
	p, _ := startConnected(t)
	p.executor = executor.New(nil)
	p.commandJournal.disk.Lock() // held across the work on a file
	defer p.commandJournal.disk.Unlock()
	p.within(t, hangs, "script_list_running", func() {
		p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: tools.CmdScriptListRunning})
	})
}
