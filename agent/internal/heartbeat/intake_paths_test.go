package heartbeat

import (
	"context"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// One id on two paths at once (command reconcile plan, review focus 1).

// inRandomOrder starts all of run at about the same moment.
func inRandomOrder(run ...func()) {
	rand.Shuffle(len(run), func(i, j int) { run[i], run[j] = run[j], run[i] })
	var all sync.WaitGroup
	for _, f := range run {
		all.Go(f)
	}
	all.Wait()
}

func TestSameIdOnWebSocketAndHeartbeatRunsOnce(t *testing.T) {
	// With a store every round costs several flushes, up to 20 ms on macOS.
	for _, tc := range []struct {
		name       string
		store      bool
		iterations int
	}{{"with a command store", true, 300}, {"without one", false, 300}} {
		t.Run(tc.name, func(t *testing.T) {
			iterations := tc.iterations
			api := newRestAPI(t, 200)
			p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
			p.pool = workerpool.New(4, 64)
			if !tc.store {
				p.commandJournal.CloseStore()
				p.commandJournal = newCommandJournal(commandJournalDir(p.resultOutbox.dir))
			}
			for range iterations {
				id := uuid.NewString()
				inRandomOrder(
					func() {
						res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
						p.onWSResultHandedOff(res)
					},
					func() { p.takePolled([]Command{{ID: id, Type: deliveryTestType}}) },
				)
				awaitCond(t, "the command to run", func() bool { return p.runs.of(id) > 0 })
				if n := p.runs.of(id); n != 1 {
					t.Fatalf("%s ran %d times", id, n)
				}
			}
			// The heartbeat's copy may have been queued last; it must not run late.
			time.Sleep(50 * time.Millisecond)
			p.runs.mu.Lock()
			defer p.runs.mu.Unlock()
			for id, n := range p.runs.runs {
				if n != 1 {
					t.Fatalf("%s ran %d times", id, n)
				}
			}
			if len(p.runs.runs) != iterations {
				t.Fatalf("%d commands ran, want %d", len(p.runs.runs), iterations)
			}
		})
	}
}

// Lifecycle commands go past the pool on both paths.
func TestSameIdOnLifecyclePathAndWebSocketRunsOnce(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	prev := handlerRegistry[tools.CmdScriptCancel]
	handlerRegistry[tools.CmdScriptCancel] = func(_ *Heartbeat, cmd Command) tools.CommandResult {
		p.runs.add(cmd.ID)
		return completed()
	}
	defer func() { handlerRegistry[tools.CmdScriptCancel] = prev }()
	// A full pool must not matter to them.
	p.pool = workerpool.New(1, 1)
	defer saturateOnePool(t, p.pool)()
	for range 60 {
		id := uuid.NewString()
		inRandomOrder(
			func() {
				p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: tools.CmdScriptCancel}))
			},
			func() { p.takePolled([]Command{{ID: id, Type: tools.CmdScriptCancel}}) },
		)
		awaitCond(t, "the command to end", func() bool {
			e, _ := p.store.Lookup(id)
			return e.State == cmdstore.StateAcked
		})
		p.wantRuns(t, id, 1)
	}
	time.Sleep(50 * time.Millisecond) // a late second run
	p.runs.mu.Lock()
	defer p.runs.mu.Unlock()
	for id, n := range p.runs.runs {
		if n != 1 {
			t.Fatalf("%s ran %d times", id, n)
		}
	}
}

// The API answers that it does not know the command: its row is gone. That ends
// the stored result, and the record with it.
func TestUnknownCommandAnswerClosesTheRecord(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(404, `{"error":"Command not found"}`))
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	id := uuid.NewString()
	p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()}})
	awaitCond(t, "the record to be closed", func() bool { e, _ := p.store.Lookup(id); return e.State == cmdstore.StateAcked })
	waitForEmptyOutbox(t, p.resultOutbox)
	p.wantRuns(t, id, 1)
}

// Whichever delivery comes first decides. If the pool refuses it, that refusal
// is the command's one result, and the other delivery does not run it either.
func TestPoolFullOnOnePathStillRunsOnceViaOther(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.verificationPool = workerpool.New(1, 1)
	release := saturateOnePool(t, p.verificationPool)

	// The pool of the first delivery is full, the second finds it free.
	id := uuid.NewString()
	verify := websocket.Command{ID: id, Type: tools.CmdBackupVerify}
	if res := p.HandleCommand(verify); res.Error != poolFullError {
		t.Fatalf("answered %+v", res)
	}
	release()
	p.wantState(t, id, cmdstore.StateFinished)
	if again := p.HandleCommand(verify); again.Error != poolFullError {
		t.Fatalf("the second delivery answered %+v; the server has the refusal already", again)
	}

	// The first delivery is queued, the pool refuses the second one's path.
	p.pool = workerpool.New(1, 1)
	busy, resume := make(chan struct{}), make(chan struct{})
	if !p.pool.Submit(func() { close(busy); <-resume }) {
		t.Fatal("setup")
	}
	<-busy
	id = uuid.NewString()
	p.takePolled([]Command{{ID: id, Type: deliveryTestType}}) // takes the one place in the queue
	<-p.polled.Flushed()
	res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
	if res.Status != "duplicate" {
		t.Fatalf("the second delivery answered %+v; a refusal would overtake the real result", res)
	}
	close(resume)
	awaitCond(t, "the command to run", func() bool { return p.runs.of(id) == 1 })
	awaitCond(t, "its result to be stored", func() bool { return p.resultOutbox.has(id) })
	if got, _ := p.resultOutbox.Get(id); got.Status != "completed" {
		t.Fatalf("stored = %+v", got)
	}
	p.wantRuns(t, id, 1)
}

// Before #14621 such a command was dropped, and its row waited for the server's
// timeout.
func TestHeartbeatCommandRejectedByFullPoolGetsFailureResult(t *testing.T) {
	for _, status := range []int{200, 403} {
		api := newRestAPI(t, status)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.pool = workerpool.New(1, 1)
		release := saturateOnePool(t, p.pool)
		id := uuid.NewString()
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()}})
		awaitCond(t, "the refusal over REST", func() bool { return len(api.submitted(id)) == 1 })
		if got := api.submitted(id)[0]; got.Status != "failed" || got.ExitCode != 1 || got.Error != poolFullError {
			t.Fatalf("submitted %+v", got)
		}
		if status == 200 {
			waitForEmptyOutbox(t, p.resultOutbox)
			awaitCond(t, "the acknowledgement", func() bool { e, _ := p.store.Lookup(id); return e.State == cmdstore.StateAcked })
		} else if got, ok := p.resultOutbox.Get(id); !ok || got.Error != poolFullError {
			t.Fatalf("stored = %+v (%v), want the refusal kept for the next connect", got, ok)
		}
		release()
		p.wantRuns(t, id, 0)

		// What the server keeps no row for is dropped as before.
		p.pool = workerpool.New(1, 1)
		release = saturateOnePool(t, p.pool)
		p.takePolled([]Command{{ID: "mon-1", Type: deliveryTestType}})
		release()
		time.Sleep(50 * time.Millisecond)
		if got := api.submitted("mon-1"); len(got) != 0 {
			t.Fatalf("submitted %+v", got)
		}
	}
}

// Before #14621 the pool was asked first, so a second delivery of a running
// command could be answered "pool full" and fail it on the server.
func TestPoolCheckHappensAfterIntake(t *testing.T) {
	api := newRestAPI(t, 200)
	started, resume := make(chan struct{}), make(chan struct{})
	p := startIntakeProcess(t, api.URL, t.TempDir(), func(Command) tools.CommandResult {
		close(started)
		<-resume
		return completed()
	})
	p.pool = workerpool.New(1, 1)
	id := uuid.NewString()
	first := make(chan websocket.CommandResult, 1)
	p.background(func() { first <- p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}) })
	<-started
	if !p.pool.Submit(func() {}) { // the queue is full now
		t.Fatal("setup")
	}
	if res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status != "duplicate" {
		t.Fatalf("second delivery answered %+v", res)
	}
	close(resume)
	if res := <-first; res.Status != "completed" {
		t.Fatalf("first delivery answered %+v", res)
	}
}

// Commands of one response reach the pool in the order the server sent them,
// before the beat goes on.
func TestPolledCommandsKeepTheirOrder(t *testing.T) {
	api := newRestAPI(t, 200)
	var mu sync.Mutex
	var order []string
	p := startIntakeProcess(t, api.URL, t.TempDir(), func(cmd Command) tools.CommandResult {
		mu.Lock()
		defer mu.Unlock()
		order = append(order, cmd.ID)
		return completed()
	})
	var cmds []Command
	var want []string
	for range 20 {
		id := uuid.NewString()
		want = append(want, id)
		cmds = append(cmds, Command{ID: id, Type: deliveryTestType})
	}
	p.takePolled(cmds)
	<-p.polled.Flushed() // twenty flushes can take longer than a beat waits
	p.drainPool(t)       // queued behind all of them
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(order, want) {
		t.Fatalf("ran %v, want %v", order, want)
	}
}

// Commands that arrive while the agent stops are not taken on: the store must
// not list them as accepted.
func TestPolledCommandOfAStoppingAgentIsNotRecorded(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.StopAcceptingCommands()
	id := uuid.NewString()
	p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()}})
	p.wantUnlisted(t, id)
	p.wantRuns(t, id, 0)

	// Over the websocket they are refused, with a stored result; the store then
	// lists them as finished, so that nobody says they were never accepted.
	res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
	if res.Status != "failed" || !p.resultOutbox.has(id) {
		t.Fatalf("answered %+v", res)
	}
	p.wantState(t, id, cmdstore.StateFinished)
}

// --- the session, on both transports ---

// beats is a server that takes heartbeats, and what the last one named.
func beats(t *testing.T) (url string, named func(h *Heartbeat) (header, answer string)) {
	t.Helper()
	headers := make(chan []string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headers <- r.Header.Values(websocket.AgentSessionHeader)
		_, _ = w.Write([]byte(`{"commands":[{"id":"` + testUUID(1) + `","type":"x","session":"forged","agentSession":"forged"}]}`))
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func(h *Heartbeat) (string, string) {
		t.Helper()
		response, ok := h.doHeartbeatPost(srv.URL, &HeartbeatPayload{})
		got := <-headers
		if !ok || len(got) > 1 || len(got) == 1 && got[0] == "" {
			t.Fatalf("%s = %q (%v)", websocket.AgentSessionHeader, got, ok)
		}
		if response.Commands[0].session != "" {
			t.Fatal("the server set the session of a command")
		}
		return strings.Join(got, ""), response.agentSession
	}
}

func TestHeartbeatRequestCarriesSessionHeader(t *testing.T) {
	url, beat := beats(t)
	p, _ := startConnected(t, websocket.CommandReconcileCapability)
	session := p.store.Identity().SessionID
	if header, answer := beat(p.Heartbeat); header != session || answer != session {
		t.Fatalf("header %q, response session %q, want %s", header, answer, session)
	}

	// A store that cannot record has no session to name, and what this beat
	// brings is not taken for something the server can ask about.
	failWrites(p)
	p.takePolled([]Command{{ID: uuid.NewString(), Type: deliveryTestType, session: session}})
	if header, answer := beat(p.Heartbeat); header != "" || answer != "" {
		t.Fatalf("header %q, response session %q while nothing can be recorded", header, answer)
	}

	// Nor has an agent without a store.
	h := newDeliveryHeartbeat(t, url, filepath.Join(t.TempDir(), "outbox"), nil)
	h.wsClient = p.wsClient
	if header, _ := beat(h); header != "" {
		t.Fatalf("header %q without a store", header)
	}
}

// A heartbeat names a session only while the server offers reconcile on the
// connection the agent has now. The process that answers a heartbeat goes by its
// own switch: named without an offer, a command that ran without a record could
// be taken for one the agent never accepted (#14985).
func TestHeartbeatNamesASessionOnlyWhileReconcileIsOffered(t *testing.T) {
	_, beat := beats(t)
	api := newSlowWelcome(t)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	session := p.commandJournal.Session()
	want := func(when, want string) {
		t.Helper()
		if header, answer := beat(p.Heartbeat); header != want || answer != want {
			t.Fatalf("%s: header %q, response session %q, want %q", when, header, answer, want)
		}
	}
	want("before there is a client", "")
	ws := connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
	want("before the welcome", "")
	offered := func() bool { return ws.HasServerCapability(websocket.CommandReconcileCapability) }
	api.welcome(t, websocket.CommandReconcileCapability)
	awaitCond(t, "the offer", offered)
	want("offered", session)
	ws.ForceReconnect()
	want("the connection that offered it is over", "")
	awaitCond(t, "the next upgrade", func() bool { return api.upgrades() == 2 })
	want("before the next welcome", "")
	api.welcome(t, websocket.CommandProgressCapability)
	awaitCond(t, "the welcome", func() bool { return ws.HasServerCapability(websocket.CommandProgressCapability) })
	want("the server offers none", "")
}

// The commands of a beat are bound to the session that beat named, not to the
// one the store has when they are taken.
func TestCommandsOfABeatCarryItsSession(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.principalTokens = p.newHeartbeatPrincipalTokens()
	failWrites(p)
	announced, unannounced := uuid.NewString(), uuid.NewString()
	p.processHeartbeatResponse(&HeartbeatResponse{agentSession: p.commandJournal.Session(),
		Commands: []Command{{ID: announced, Type: deliveryTestType}}})
	p.processHeartbeatResponse(&HeartbeatResponse{Commands: []Command{{ID: unannounced, Type: deliveryTestType}}})
	awaitCond(t, "both answers", func() bool {
		return len(api.submitted(announced)) == 1 && len(api.submitted(unannounced)) == 1
	})
	p.wantRuns(t, announced, 0)
	p.wantRuns(t, unannounced, 1)
}

// sessionLog is a server that notes the session of every connection.
type sessionLog struct {
	*fakeAPI
	mu       sync.Mutex
	sessions []string
}

func (s *sessionLog) seen() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.sessions)
}

func newSessionLog(t *testing.T, acks bool) *sessionLog {
	t.Helper()
	log := &sessionLog{fakeAPI: newFakeAPI(t, acks, restStatus(403, `{}`))}
	log.capabilities = []string{websocket.CommandReconcileCapability}
	inner := log.Config.Handler
	log.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocketUpgrade(r) {
			log.mu.Lock()
			log.sessions = append(log.sessions, r.Header.Get(websocket.AgentSessionHeader))
			log.mu.Unlock()
		}
		inner.ServeHTTP(w, r)
	})
	return log
}

func websocketUpgrade(r *http.Request) bool { return r.Header.Get("Upgrade") == "websocket" }

// nearlyFullStore opens a store under root that rotates with the next command
// but one, if none is acknowledged.
func nearlyFullStore(t *testing.T, root string) *storeGuard {
	t.Helper()
	const unackedCap = 20_000 // cmdstore's default
	store, report, err := cmdstore.Open(root, intakeAgent, cmdstore.Options{Import: func() []cmdstore.ImportEntry {
		entries := make([]cmdstore.ImportEntry, unackedCap-1)
		for i := range entries {
			entries[i] = cmdstore.ImportEntry{ID: uuid.NewString(), State: cmdstore.StateFinished}
		}
		return entries
	}})
	if err != nil || report.Rotated {
		t.Fatalf("setup: %+v, %v", report, err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return newStoreGuard(store)
}

// fillStore puts a nearly full store in the place of p's own.
func (p *intakeAgentProcess) fillStore(t *testing.T) {
	t.Helper()
	p.commandJournal.CloseStore()
	guard := nearlyFullStore(t, t.TempDir())
	p.store = &hookedStore{Store: guard.store.(*cmdstore.Store)}
	guard.store = p.store
	guard.onSession = p.announceSession
	p.commandJournal.store = guard
}

// A rotation gives the store a new session. The server has to learn it, and the
// command whose acceptance caused it runs like any other.
func TestNewSessionAfterRotationForcesReconnect(t *testing.T) {
	api := newSessionLog(t, false)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.fillStore(t)
	connectWS(t, p.Heartbeat, api.URL)
	before := p.store.Identity().SessionID
	if got := api.seen(); !slices.Equal(got, []string{before}) {
		t.Fatalf("connected under %v, want %s", got, before)
	}
	fits, rotates := uuid.NewString(), uuid.NewString()
	for _, id := range []string{fits, rotates} {
		api.write(t, map[string]any{"id": id, "type": deliveryTestType})
		awaitCond(t, "the result", func() bool { return len(api.framesFor(id)) >= 1 })
	}
	after := p.store.Identity().SessionID
	if after == before {
		t.Fatal("setup: the store did not rotate")
	}
	awaitCond(t, "a connection under the new session", func() bool {
		return slices.Equal(api.seen(), []string{before, after}) && api.connections() == 2
	})
	for _, id := range []string{fits, rotates} {
		p.wantRuns(t, id, 1)
	}

	// The rotation dropped most finished commands from the store. This process
	// still knows its own: a duplicate that comes only now does not run.
	for _, id := range []string{fits, rotates} {
		api.write(t, map[string]any{"id": id, "type": deliveryTestType})
	}
	if !probeReadPump(t, api.fakeAPI) {
		t.Fatal("the read pump stopped")
	}
	time.Sleep(100 * time.Millisecond)
	for _, id := range []string{fits, rotates} {
		p.wantRuns(t, id, 1)
	}
}

// Rotation in the middle of an intake that races others: every command runs
// once, whichever store it is recorded in.
func TestRotationDuringConcurrentIntake(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.fillStore(t)
	p.pool = workerpool.New(4, 256)
	before := p.store.Identity().SessionID
	var ids []string
	var deliveries []func()
	for range 40 {
		id := uuid.NewString()
		ids = append(ids, id)
		for range 2 {
			deliveries = append(deliveries, func() {
				p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: before, Reconcile: websocket.KnownReconcileOffer(true)}))
			})
		}
	}
	inRandomOrder(deliveries...)
	if p.store.Identity().SessionID == before {
		t.Fatal("setup: no rotation")
	}
	for _, id := range ids {
		p.wantRuns(t, id, 1)
	}
}

// A finished command the store forgot in a rotation is still known here.
func TestDuplicateOfACommandForgottenInARotationDoesNotRun(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	old := uuid.NewString()
	p.handled.add(old) // ran here, ended, and is not in the store any more
	p.handled.end(old, "")
	res := p.HandleCommand(websocket.Command{ID: old, Type: deliveryTestType})
	if res.Status != "duplicate" {
		t.Fatalf("answered %+v", res)
	}
	p.wantRuns(t, old, 0)
	p.wantState(t, old, cmdstore.StateFinished) // and not left as accepted, for a restart to report
}

// While the store cannot record, the server is told no session; the agent works
// as it did without a store. Once it can again, it is told a new one.
func TestSessionIsWithdrawnWhileTheStoreCannotRecord(t *testing.T) {
	api := newSessionLog(t, true)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.resumeAfter = time.Second
	connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the server's side of the connection", func() bool { return api.connections() == 1 })
	session := p.store.Identity().SessionID

	failWrites(p)
	refused := uuid.NewString()
	api.write(t, map[string]any{"id": refused, "type": deliveryTestType})
	awaitCond(t, "the refusal", func() bool { return len(api.framesFor(refused)) >= 1 })
	awaitCond(t, "a connection without a session", func() bool { return slices.Equal(api.seen(), []string{session, ""}) })

	runs := uuid.NewString()
	awaitCond(t, "the new socket", func() bool { return api.connections() == 2 })
	api.write(t, map[string]any{"id": runs, "type": deliveryTestType})
	awaitCond(t, "an unrecorded command to run", func() bool { return p.runs.of(runs) == 1 })

	p.store.hook(nil, nil)
	time.Sleep(time.Second)
	recorded := uuid.NewString()
	api.write(t, map[string]any{"id": recorded, "type": deliveryTestType})
	awaitCond(t, "a connection under a session", func() bool { return len(api.seen()) == 3 })
	if got, now := api.seen()[2], p.store.Identity().SessionID; got != now || got == session {
		t.Fatalf("connected under %q; the store has %q, and had %q", got, now, session)
	}
	p.wantRuns(t, refused, 0)
	p.wantRuns(t, runs, 1)
	awaitCond(t, "the recorded command to run", func() bool { return p.runs.of(recorded) == 1 })
}

// An old server ignores the header, sends no reconcile frames, and everything
// else is as before.
func TestOldServerIgnoringHeaderChangesNothing(t *testing.T) {
	api := newFakeAPI(t, true, restStatus(200, `{}`)) // does not look at the header
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the socket", func() bool { return api.connections() == 1 })
	id := uuid.NewString()
	for range 2 {
		api.write(t, map[string]any{"id": id, "type": deliveryTestType})
	}
	awaitCond(t, "the result", func() bool { return len(api.framesFor(id)) >= 1 })
	waitForEmptyOutbox(t, p.resultOutbox)
	time.Sleep(100 * time.Millisecond)
	p.wantRuns(t, id, 1)
	if api.connections() != 1 {
		t.Fatal("the agent reconnected")
	}
}

// A command the stopping agent reports as not run is not run: a worker that is
// free only after that report must not start it.
func TestQueuedCommandReportedAtTheStopNeverStarts(t *testing.T) {
	api := newRestAPI(t, 403) // no acknowledgement, which would move the record on
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.stopChan = make(chan struct{})
	p.pool = workerpool.New(1, 4)
	release := saturateWorker(t, p.pool)
	id := uuid.NewString()
	answer := make(chan websocket.CommandResult, 1)
	p.background(func() { answer <- p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}) })
	awaitCond(t, "the command to be recorded", func() bool { _, ok := p.store.Lookup(id); return ok })
	close(p.stopChan)
	if res := <-answer; res.Error != "agent is shutting down" {
		t.Fatalf("answered %+v", res)
	}
	release()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	p.pool.Drain(ctx)
	p.wantRuns(t, id, 0)
	p.wantState(t, id, cmdstore.StateFinished)
}

// saturateWorker occupies the one worker of p and leaves its queue empty.
func saturateWorker(t *testing.T, p *workerpool.Pool) (release func()) {
	t.Helper()
	busy, resume := make(chan struct{}), make(chan struct{})
	if !p.Submit(func() { close(busy); <-resume }) {
		t.Fatal("setup")
	}
	<-busy
	release = sync.OnceFunc(func() { close(resume) })
	t.Cleanup(release)
	return release
}

// Nor is a second delivery of a command that is queued or running refused while
// the agent stops: the refusal would reach the server before the real result.
func TestStoppingAgentDoesNotRefuseACommandItHasTakenOn(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.pool = workerpool.New(1, 4)
	release := saturateWorker(t, p.pool)
	id := uuid.NewString()
	p.takePolled([]Command{{ID: id, Type: deliveryTestType}}) // queued
	<-p.polled.Flushed()
	p.StopAcceptingCommands()
	again := websocket.Command{ID: id, Type: deliveryTestType}
	if res := p.HandleCommand(again); res.Status != "duplicate" {
		t.Fatalf("answered %+v", res)
	}
	release()
	awaitCond(t, "the command's own result", func() bool { return p.resultOutbox.has(id) })
	if res := p.HandleCommand(again); res.Status != "completed" {
		t.Fatalf("answered %+v, want the stored result", res)
	}
	p.wantRuns(t, id, 1)
}
