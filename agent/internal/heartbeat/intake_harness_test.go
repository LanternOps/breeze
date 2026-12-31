package heartbeat

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

const intakeAgent = "agent-1"

// hookedStore is a real command store whose calls a test can delay, fail, or
// stop the process at.
type hookedStore struct {
	*cmdstore.Store
	degraded atomic.Bool // the store says so, whatever its last write did

	mu sync.Mutex
	// before runs before a call reaches the store. An error takes its place.
	before func(call, id string) error
	// after runs when the store has returned, before the caller hears of it.
	after func(call, id string)
	// asked runs when somebody asks whether the store is degraded, before the answer.
	asked func()
}

func (s *hookedStore) hook(before func(call, id string) error, after func(call, id string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.before, s.after = before, after
}

func (s *hookedStore) around(call, id string, run func()) error {
	s.mu.Lock()
	before, after := s.before, s.after
	s.mu.Unlock()
	if before != nil {
		if err := before(call, id); err != nil {
			return err
		}
	}
	run()
	if after != nil {
		after(call, id)
	}
	return nil
}

func (s *hookedStore) Intake(id, typ, redeliveryOf string) (d cmdstore.IntakeDecision, identity cmdstore.Identity, err error) {
	if hooked := s.around("Intake", id, func() { d, identity, err = s.Store.Intake(id, typ, redeliveryOf) }); hooked != nil {
		return cmdstore.NotDurable, s.Identity(), hooked
	}
	return d, identity, err
}

func (s *hookedStore) Finish(id string) (identity cmdstore.Identity, err error) {
	if hooked := s.around("Finish", id, func() { identity, err = s.Store.Finish(id) }); hooked != nil {
		return s.Identity(), hooked
	}
	return identity, err
}

func (s *hookedStore) Acked(id string) (err error) {
	if hooked := s.around("Acked", id, func() { err = s.Store.Acked(id) }); hooked != nil {
		return hooked
	}
	return err
}

func (s *hookedStore) Degraded() bool {
	s.mu.Lock()
	asked := s.asked
	s.mu.Unlock()
	if asked != nil {
		asked()
	}
	return s.degraded.Load() || s.Store.Degraded()
}

func (s *hookedStore) Disown(id, requestID string) (identity cmdstore.Identity, err error) {
	if hooked := s.around("Disown", id, func() { identity, err = s.Store.Disown(id, requestID) }); hooked != nil {
		return cmdstore.Identity{}, hooked
	}
	return identity, err
}

func (s *hookedStore) Recover() (err error) {
	if hooked := s.around("Recover", "", func() { err = s.Store.Recover() }); hooked != nil {
		return hooked
	}
	if err == nil {
		s.degraded.Store(false)
	}
	return err
}

func (s *hookedStore) Renew() (err error) {
	if hooked := s.around("Renew", "", func() { err = s.Store.Renew() }); hooked != nil {
		return hooked
	}
	if err == nil {
		s.degraded.Store(false)
	}
	return err
}

// executions counts how often each command ran.
type executions struct {
	mu   sync.Mutex
	runs map[string]int
}

func (e *executions) of(id string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.runs[id]
}

func (e *executions) add(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.runs == nil {
		e.runs = map[string]int{}
	}
	e.runs[id]++
}

// countRuns has commands of deliveryTestType counted in runs, and run by run if
// there is one.
func countRuns(t *testing.T, runs *executions, run ...func(cmd Command) tools.CommandResult) {
	handlerRegistry[deliveryTestType] = func(_ *Heartbeat, cmd Command) tools.CommandResult {
		runs.add(cmd.ID)
		if len(run) > 0 && run[0] != nil {
			return run[0](cmd)
		}
		return completed()
	}
	t.Cleanup(func() { delete(handlerRegistry, deliveryTestType) })
}

// intakeAgentProcess is one agent process with a command store under root.
type intakeAgentProcess struct {
	*Heartbeat
	store *hookedStore
	runs  *executions
	root  string
	// deliveries are those that a test started and need not have waited for.
	deliveries sync.WaitGroup
}

// background runs run, which hands the agent a command, on a goroutine of its
// own. A test starts every such goroutine here, not with a go statement: the
// result can be stored after the test has ended, and the process's cleanup waits
// for that before the directory is removed.
func (p *intakeAgentProcess) background(run func()) { p.deliveries.Go(run) }

// startIntakeProcess starts the agent on root as the constructor does: outbox,
// store, import and recovery. Commands of deliveryTestType run run, which may
// be nil.
func startIntakeProcess(t *testing.T, url, root string, run func(cmd Command) tools.CommandResult) *intakeAgentProcess {
	t.Helper()
	runs := &executions{}
	countRuns(t, runs, run)

	h := newDeliveryHeartbeat(t, url, filepath.Join(root, resultOutboxDirName), nil)
	h.resultOutbox = outboxOf(h.resultOutbox.dir, intakeAgent)
	settleDisk(h.resultOutbox)
	h.commandJournal = openCommandJournal(h.resultOutbox)
	if h.commandJournal.store == nil {
		t.Fatal("no command store")
	}
	store := &hookedStore{Store: h.commandJournal.store.store.(*cmdstore.Store)}
	h.commandJournal.store.store = store
	h.pool = workerpool.New(1, 64)
	h.recoverCommands()
	guard := h.commandJournal.store
	p := &intakeAgentProcess{Heartbeat: h, store: store, runs: runs, root: root}
	t.Cleanup(func() {
		// Whatever still writes to this directory has to be through with it before
		// it is removed: first the deliveries on their way in, while the pool still
		// takes their commands, then the commands that run or are queued.
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		delivered := make(chan struct{})
		go func() {
			defer close(delivered)
			p.deliveries.Wait()
			<-h.polled.Flushed()
		}()
		select {
		case <-delivered:
		case <-ctx.Done(): // reported below
		}
		if h.pool != nil {
			h.pool.StopAccepting()
			h.pool.Drain(ctx)
		}
		if ctx.Err() != nil {
			t.Error("a delivery or a command never ended")
		}
		guard.close()
		// Answers, submitted results, and what was recorded late, may still be on
		// their way to this disk.
		settled := make(chan struct{})
		go func() {
			defer close(settled)
			h.answers.Wait()
			h.twins.Wait()
			guard.lates.Wait()
			<-guard.behind.Flushed()
			<-h.commandJournal.cleaner.Flushed()
			<-h.resultOutbox.cleaner.Flushed()
		}()
		select {
		case <-settled:
		case <-time.After(2 * time.Minute):
			t.Error("an answer, a submitted result or a late record was never dealt with")
		}
	})
	return p
}

// restart is the next process on the same disk.
func (p *intakeAgentProcess) restart(t *testing.T, url string, run func(cmd Command) tools.CommandResult) *intakeAgentProcess {
	t.Helper()
	<-p.commandJournal.cleaner.Flushed()
	<-p.resultOutbox.cleaner.Flushed()
	p.commandJournal.CloseStore()
	return startIntakeProcess(t, url, p.root, run)
}

func (p *intakeAgentProcess) wantState(t *testing.T, id string, want cmdstore.State) {
	t.Helper()
	if e, ok := p.store.Lookup(id); !ok || e.State != want {
		t.Fatalf("the store has %+v (%v) for %s, want %s", e, ok, id, want)
	}
}

// wantClosed is for a command whose result the server may have acknowledged by
// now: its record is finished, or acked already.
func (p *intakeAgentProcess) wantClosed(t *testing.T, id string) {
	t.Helper()
	if e, ok := p.store.Lookup(id); !ok || !isClosed(e) {
		t.Fatalf("the store has %+v (%v) for %s, want it closed", e, ok, id)
	}
}

func isClosed(e cmdstore.Entry) bool {
	return e.State == cmdstore.StateFinished || e.State == cmdstore.StateAcked
}

func (p *intakeAgentProcess) wantUnlisted(t *testing.T, id string) {
	t.Helper()
	if e, ok := p.store.Lookup(id); ok {
		t.Fatalf("the store lists %s as %+v", id, e)
	}
}

func (p *intakeAgentProcess) wantRuns(t *testing.T, id string, want int) {
	t.Helper()
	if got := p.runs.of(id); got != want {
		t.Fatalf("%s ran %d times, want %d", id, got, want)
	}
}

// restAPI records what is submitted over REST and answers it with status.
type restAPI struct {
	*fakeAPI
	mu     sync.Mutex
	bodies map[string][]tools.CommandResult
}

func newRestAPI(t *testing.T, status int) *restAPI {
	t.Helper()
	api := &restAPI{bodies: map[string][]tools.CommandResult{}}
	api.fakeAPI = newFakeAPI(t, false, func(w http.ResponseWriter, r *http.Request) {
		var body tools.CommandResult
		_ = json.NewDecoder(r.Body).Decode(&body)
		parts := strings.Split(r.URL.Path, "/")
		api.mu.Lock()
		id := parts[len(parts)-2]
		api.bodies[id] = append(api.bodies[id], body)
		api.mu.Unlock()
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{}`))
	})
	return api
}

func (a *restAPI) submitted(id string) []tools.CommandResult {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]tools.CommandResult(nil), a.bodies[id]...)
}

// setWait makes every wait for the store end after d. A real flush can take
// longer than any d short enough for a test, so call patient before the test
// relies on one. Neither while a command waits.
func (g *storeGuard) setWait(d time.Duration) { g.wait, g.recordWait = d, d }

// patient lets a real flush take as long as it likes.
func (g *storeGuard) patient() { g.setWait(10 * time.Minute) }

// hangs is the limit for what a stuck disk would hold up until it is released.
const hangs = time.Minute

// path is one of the ways a command reaches the agent.
type path struct {
	name string
	// deliver hands cmd to the agent and returns what the agent sends for it, or
	// nil if it sends nothing.
	deliver func(t *testing.T, p *intakeAgentProcess, api *restAPI, cmd Command) *websocket.CommandResult
}

var intakePaths = []path{
	{"websocket", func(t *testing.T, p *intakeAgentProcess, _ *restAPI, cmd Command) *websocket.CommandResult {
		res := p.HandleCommand(websocket.Command{ID: cmd.ID, Type: cmd.Type, Payload: cmd.Payload,
			RedeliveryOf: cmd.RedeliveryOf, AgentSession: cmd.session, Reconcile: websocket.KnownReconcileOffer(true)})
		if res.Status == "duplicate" || res.Status == tools.StatusResultHandedOff {
			return nil // the client drops both
		}
		p.onWSResultHandedOff(res)
		return &res
	}},
	{"heartbeat", func(t *testing.T, p *intakeAgentProcess, api *restAPI, cmd Command) *websocket.CommandResult {
		t.Helper()
		before := len(api.submitted(cmd.ID))
		cmd.reconcile = websocket.KnownReconcileOffer(true)
		p.takePolled([]Command{cmd})
		<-p.polled.Flushed() // takePolled does not wait for ever
		p.drainPool(t)
		p.answers.Wait()
		sent := api.submitted(cmd.ID)[before:]
		switch len(sent) {
		case 0:
			return nil
		case 1:
			res := toWSCommandResult(cmd.ID, sent[0])
			return &res
		}
		t.Fatalf("%d results for one delivery: %+v", len(sent), sent)
		return nil
	}},
}

// drainPool returns once the pool has run what was submitted so far.
func (p *intakeAgentProcess) drainPool(t *testing.T) {
	t.Helper()
	idle := make(chan struct{})
	if !p.pool.Submit(func() { close(idle) }) {
		t.Fatal("the pool is full")
	}
	<-idle
}

// acceptedOnDisk reports whether the store's log on disk lists id as accepted.
func acceptedOnDisk(t *testing.T, root, id string) bool {
	t.Helper()
	logs, _ := filepath.Glob(filepath.Join(root, "commands", "accept-*.log"))
	for _, path := range logs {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Error(err)
		}
		for line := range strings.Lines(string(raw)) {
			if strings.Contains(line, id) && strings.Contains(line, `"accepted"`) {
				return true
			}
		}
	}
	return false
}

// A test can end while a delivery it started still waits. Its result is stored
// after that, and the directory must not be removed before.
func TestProcessCleanupWaitsForDeliveriesUnderWay(t *testing.T) {
	for _, path := range []string{"websocket", "heartbeat"} {
		t.Run(path, func(t *testing.T) {
			var stored atomic.Bool
			t.Run("a test that does not wait", func(t *testing.T) {
				p := startIntakeProcess(t, newRestAPI(t, 403).URL, t.TempDir(), nil)
				p.commandJournal.store.patient()
				flush := p.resultOutbox.syncFile
				p.resultOutbox.syncFile = func(f *os.File) error {
					time.Sleep(200 * time.Millisecond) // a cleanup that does not wait is over by now
					defer stored.Store(true)
					return flush(f)
				}
				p.stall(t)
				p.arrive(t, path, uuid.NewString(), deliveryTestType, p.commandJournal.Session())
			})
			if !stored.Load() {
				t.Fatal("the directory was removed before the result was stored")
			}
		})
	}
}
