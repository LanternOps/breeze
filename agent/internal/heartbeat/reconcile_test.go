package heartbeat

import (
	"errors"
	"math/rand/v2"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/websocket"
)

const (
	running       = websocket.ReconcileRunning
	finished      = websocket.ReconcileFinished
	neverAccepted = websocket.ReconcileNeverAccepted
	indeterminate = websocket.ReconcileIndeterminate
)

func wantStates(t *testing.T, got []websocket.ReconcileState, want ...websocket.ReconcileState) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("answered %v, want %v", got, want)
	}
}

// --- the hello ---

func TestHelloOnlyWhenCapabilityAdvertised(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(403, `{}`)) // an old server
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	connectWS(t, p.Heartbeat, api.URL)
	stored := uuid.NewString()
	mustPut(t, p.resultOutbox, testResult(stored))
	api.writeFrame(t, newRequest(deliveryTestType, uuid.NewString())) // it would not
	if !probeReadPump(t, api) {
		t.Fatal("the read pump stopped")
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	if n := len(api.others[api.conns[0]]); n != 0 {
		t.Fatalf("%d frames an old server would refuse", n)
	}
}

func TestHelloNamesTheStoreAndTheSessionOfTheUpgrade(t *testing.T) {
	api := newSessionLog(t, false)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	ws := connectWS(t, p.Heartbeat, api.URL)
	for conn := range 2 {
		hello, identity := api.awaitHello(t, conn), p.store.Identity()
		checkHello(t, hello)
		if hello.StoreID != identity.StoreID || hello.SessionID != identity.SessionID || hello.SessionID != api.seen()[conn] {
			t.Fatalf("hello %+v on a connection of session %s, the store is %+v", hello, api.seen()[conn], identity)
		}
		if conn == 0 {
			ws.ForceReconnect()
		}
	}
}

func TestNoHelloWithoutAStoreThatCanVouch(t *testing.T) {
	for name, spoil := range map[string]func(t *testing.T, p *intakeAgentProcess){
		"no store": func(_ *testing.T, p *intakeAgentProcess) { p.commandJournal.CloseStore(); p.commandJournal.store = nil },
		"it cannot record": func(t *testing.T, p *intakeAgentProcess) {
			failWrites(p)
			p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType})
			if p.commandJournal.Session() != "" {
				t.Fatal("setup: it still has a session")
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			api := newFakeAPI(t, false, restStatus(403, `{}`))
			api.capabilities = []string{websocket.CommandReconcileCapability}
			p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
			spoil(t, p)
			connectWS(t, p.Heartbeat, api.URL)
			awaitCond(t, "the connection", func() bool { return api.connections() == 1 })
			id := uuid.NewString()
			req := newRequest(deliveryTestType, id) // from a server that asks all the same
			api.writeFrame(t, req)
			if !probeReadPump(t, api) {
				t.Fatal("the read pump stopped")
			}
			<-p.reconciles.requests.Flushed()
			if n := len(api.framesOf(t, 0, websocket.ReconcileHelloType)) + len(api.answersTo(t, 0, req.RequestID)); n != 0 {
				t.Fatalf("%d frames without a store that can vouch for them", n)
			}
		})
	}
}

// The store can take a new session in the moment between the welcome's check and
// the hello. The server would drop such a hello: the reconnect brings the right one.
func TestNoHelloUnderAnotherSessionThanTheUpgrade(t *testing.T) {
	api := newSessionLog(t, false)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	ws := newDeliveryClient(p.Heartbeat, api.URL)
	first := true
	ws.OnReconcileOffered = func(conn *websocket.ReconcileConn) { // on the read pump
		if first {
			first = false
			p.commandJournal.store.call(func() { _ = p.store.Renew() })
		}
		p.sayHello(conn)
	}
	go ws.Start()
	t.Cleanup(ws.Stop)
	hello := api.awaitHello(t, 1)
	if len(api.framesOf(t, 0, websocket.ReconcileHelloType)) != 0 || hello.SessionID != api.seen()[1] {
		t.Fatalf("hello %+v; sessions of the upgrades: %v", hello, api.seen())
	}
}

func TestHelloDegradedWhileStoreCannotWrite(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.store.degraded.Store(true)
	connectWS(t, p.Heartbeat, api.URL)
	if hello := api.awaitHello(t, 0); !hello.Degraded {
		t.Fatalf("hello %+v", hello)
	}
}

// degradedAgent has told a server that offers reconcile that its store cannot
// write. It looks often whether that has changed.
func degradedAgent(t *testing.T, before func(call, id string) error) (*intakeAgentProcess, *fakeAPI, *websocket.Client) {
	t.Helper()
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.reconciles.lookEvery = 5 * time.Millisecond
	p.store.degraded.Store(true)
	p.store.hook(before, nil)
	ws := connectWS(t, p.Heartbeat, api.URL)
	if hello := api.awaitHello(t, 0); !hello.Degraded {
		t.Fatalf("setup: hello %+v", hello)
	}
	return p, api, ws
}

func (f *fakeAPI) hellos(t *testing.T, conn int) (hellos []websocket.ReconcileHello) {
	t.Helper()
	for _, raw := range f.framesOf(t, conn, websocket.ReconcileHelloType) {
		var hello websocket.ReconcileHello
		decodeStrictly(t, raw, &hello)
		hellos = append(hellos, hello)
	}
	return hellos
}

// #15086: a store that could not write as the agent connected can later. The
// agent says so on the same connection, once, also if no command comes whose
// record would show it.
func TestHelloAgainOnceTheStoreCanWrite(t *testing.T) {
	var broken atomic.Bool
	broken.Store(true)
	var tries atomic.Int32
	p, api, _ := degradedAgent(t, func(call, _ string) error {
		if call == "Recover" {
			tries.Add(1)
			if broken.Load() {
				return errors.New("no space left on device")
			}
		}
		return nil
	})
	awaitCond(t, "some tries", func() bool { return tries.Load() >= 3 })
	if n := len(api.hellos(t, 0)); n != 1 {
		t.Fatalf("%d hellos while the disk is full", n)
	}
	broken.Store(false)
	awaitCond(t, "the second hello", func() bool { return len(api.hellos(t, 0)) == 2 })
	first, again := api.hellos(t, 0)[0], api.hellos(t, 0)[1]
	if again.Degraded || again.StoreID != first.StoreID || again.SessionID != first.SessionID || !slices.Equal(again.Lineage, first.Lineage) {
		t.Fatalf("said %+v, then %+v", first, again)
	}
	wantStates(t, api.ask(t, newRequest(deliveryTestType, uuid.NewString())), neverAccepted)

	p.store.degraded.Store(true) // a relapse is not announced, nor is the end of it
	awaitCond(t, "the store to write again", func() bool { return !p.store.Degraded() })
	time.Sleep(50 * time.Millisecond)
	if n := len(api.hellos(t, 0)); n != 2 || api.connections() != 1 {
		t.Fatalf("%d hellos on %d connections, want two on one", n, api.connections())
	}
}

// A store that has failed to record a command is not trusted at once (storeGuard).
// Until it is, the agent does not vouch for it either.
func TestNoSecondHelloBeforeTheStoreIsTrustedAgain(t *testing.T) {
	p, api, _ := degradedAgent(t, func(call, _ string) error {
		if call == "Recover" || call == "Renew" {
			return errors.New("no space left on device")
		}
		return nil
	})
	guard := p.commandJournal.store
	trust := func(trusted bool) { guard.mu.Lock(); defer guard.mu.Unlock(); guard.failing = !trusted }
	trust(false)
	p.store.degraded.Store(false)
	time.Sleep(100 * time.Millisecond)
	if n := len(api.hellos(t, 0)); n != 1 {
		t.Fatalf("%d hellos for a store that is not trusted", n)
	}
	trust(true)
	awaitCond(t, "the second hello", func() bool { return len(api.hellos(t, 0)) == 2 })
}

// Under another session than the connection's a hello counts for nothing. The
// reconnect that is due says it.
func TestNoSecondHelloUnderAnotherSession(t *testing.T) {
	p, api, _ := degradedAgent(t, func(call, _ string) error {
		if call == "Recover" {
			return errors.New("no space left on device")
		}
		return nil
	})
	p.commandJournal.store.call(func() { _ = p.store.Renew() })
	p.store.degraded.Store(false)
	hello := api.awaitHello(t, 1)
	if n := len(api.hellos(t, 0)); n != 1 {
		t.Fatalf("%d hellos on the first connection", n)
	}
	if hello.Degraded || hello.SessionID != p.store.Identity().SessionID {
		t.Fatalf("hello %+v on the second one", hello)
	}
}

// What a look at the store has read can change before it has read the rest. Here
// the store can write again just as the look asks for that.
func TestNoSecondHelloWhenTheStoreChangesDuringTheLook(t *testing.T) {
	during := func(p *intakeAgentProcess, change func()) {
		guard := p.commandJournal.store
		var once sync.Once
		p.store.mu.Lock()
		defer p.store.mu.Unlock()
		p.store.asked = func() {
			if !guard.mu.TryLock() {
				return // mend asks too, and holds the lock
			}
			guard.mu.Unlock()
			once.Do(change)
		}
	}
	full := func(call, _ string) error {
		if call == "Recover" {
			return errors.New("no space left on device")
		}
		return nil
	}

	t.Run("it has another session", func(t *testing.T) {
		p, api, _ := degradedAgent(t, full)
		during(p, func() { _ = p.store.Renew() })
		hello := api.awaitHello(t, 1)
		if n := len(api.hellos(t, 0)); n != 1 {
			t.Fatalf("%d hellos on the first connection", n)
		}
		if hello.Degraded || hello.SessionID != p.store.Identity().SessionID {
			t.Fatalf("hello %+v on the second one", hello)
		}
	})
	t.Run("it is not trusted", func(t *testing.T) {
		p, api, _ := degradedAgent(t, func(call, _ string) error {
			if call == "Recover" || call == "Renew" {
				return errors.New("no space left on device")
			}
			return nil
		})
		guard := p.commandJournal.store
		trust := func(trusted bool) { guard.mu.Lock(); defer guard.mu.Unlock(); guard.failing = !trusted }
		changed := make(chan struct{})
		during(p, func() { trust(false); p.store.degraded.Store(false); close(changed) })
		<-changed
		time.Sleep(50 * time.Millisecond)
		if n := len(api.hellos(t, 0)); n != 1 {
			t.Fatalf("%d hellos for a store that is not trusted", n)
		}
		trust(true)
		awaitCond(t, "the second hello", func() bool { return len(api.hellos(t, 0)) == 2 })
	})
	t.Run("it is not trusted as the connection opens", func(t *testing.T) {
		api := newFakeAPI(t, false, restStatus(403, `{}`))
		api.capabilities = []string{websocket.CommandReconcileCapability}
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.reconciles.lookEvery = time.Hour // only the first hello asks
		p.store.degraded.Store(true)
		guard := p.commandJournal.store
		changed := make(chan struct{})
		during(p, func() {
			guard.mu.Lock()
			guard.failing = true
			guard.mu.Unlock()
			p.store.degraded.Store(false)
			close(changed)
		})
		connectWS(t, p.Heartbeat, api.URL)
		<-changed
		time.Sleep(50 * time.Millisecond)
		if n := len(api.hellos(t, 0)); n != 0 {
			t.Fatalf("%d hellos for a store that is not trusted", n)
		}
	})
}

// Who waits for the store on a connection stops when that is over, also if the
// store never recovers: an agent that reconnects often must not collect them.
func TestWaitForTheStoreEndsWithItsConnection(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.reconciles.lookEvery = 5 * time.Millisecond
	p.store.degraded.Store(true)
	p.store.hook(func(call, _ string) error {
		if call == "Recover" {
			return errors.New("no space left on device")
		}
		return nil
	}, nil)
	ws := newDeliveryClient(p.Heartbeat, api.URL)
	waiting, over := make(chan struct{}), make(chan struct{})
	first := true
	ws.OnReconcileOffered = func(conn *websocket.ReconcileConn) { // on the read pump
		if !first {
			return
		}
		first = false
		go func() {
			defer close(over)
			close(waiting)
			p.tendStore(p.commandJournal.store, conn)
		}()
	}
	go ws.Start()
	t.Cleanup(ws.Stop)
	<-waiting
	select {
	case <-over:
		t.Fatal("it stopped waiting on a connection that is up")
	case <-time.After(50 * time.Millisecond):
	}
	ws.ForceReconnect()
	select {
	case <-over:
	case <-time.After(30 * time.Second):
		t.Fatal("it still waits on a connection that is over")
	}
}

// A disk that does not answer holds up one try, however often the agent connects
// and whatever it hears of commands.
func TestTriesOfAHangingDiskDoNotPileUp(t *testing.T) {
	for name, failed := range map[string]func(p *intakeAgentProcess){
		"a write failed":     func(p *intakeAgentProcess) { p.store.degraded.Store(true) },
		"no session is left": func(p *intakeAgentProcess) { p.commandJournal.store.noteStall() },
	} {
		t.Run(name, func(t *testing.T) {
			p, api := idleAgent(t)
			guard := p.commandJournal.store
			release := make(chan struct{})
			var tries atomic.Int32
			p.store.hook(func(call, _ string) error {
				if call == "Recover" || call == "Renew" {
					tries.Add(1)
					<-release
				}
				return nil
			}, nil)
			defer p.awaitTry(t)
			defer close(release)
			failed(p)
			awaitCond(t, "the first try", func() bool { return tries.Load() == 1 })
			for range 3 {
				before := api.connections()
				p.wsClient.ForceReconnect()
				awaitCond(t, "a connection", func() bool { return api.connections() > before })
				guard.noteIntake(cmdstore.Run, nil)
				time.Sleep(30 * time.Millisecond)
			}
			if n := tries.Load(); n != 1 {
				t.Fatalf("%d tries wait for the disk", n)
			}
		})
	}
}

// awaitTry returns once no try to write is under way.
func (p *intakeAgentProcess) awaitTry(t *testing.T) {
	t.Helper()
	guard := p.commandJournal.store
	awaitCond(t, "the try to end", func() bool { guard.mu.Lock(); defer guard.mu.Unlock(); return !guard.trying })
}

// --- the answer, beside the shared cases (reconcile_cases_test.go) ---

// A command is given up on disk before the server hears of it, so a crash in
// between leaves one the agent will neither run nor offer again.
func TestKillAfterDisownFsyncBeforeAnswer_LaterAskAnswersIndeterminate(t *testing.T) {
	asked := websocket.ReconcileRequest{Type: websocket.ReconcileRequestType, RequestID: testUUID(9),
		Commands: []websocket.ReconcileRequestItem{{ID: testUUID(1), Type: deliveryTestType}}}
	dead := newFakeAPI(t, false, restStatus(403, `{}`))
	dead.capabilities = []string{websocket.CommandReconcileCapability}
	dead.send = []any{asked}
	dir := killHelperAt(t, "TestIntakeCrashHelper", "disowned-not-answered", dead.URL, nil)
	if n := len(dead.answersTo(t, 0, asked.RequestID)); n != 0 {
		t.Fatal("the answer overtook the disk")
	}

	p, api := startReconciling(t, dir)
	p.wantState(t, testUUID(1), cmdstore.StateDisowned)
	wantStates(t, api.ask(t, newRequest(deliveryTestType, testUUID(1))), indeterminate)
	p.deliver(websocket.Command{ID: testUUID(1), Type: deliveryTestType}) // the original, late
	p.deliver(resend(testUUID(1), deliveryTestType, uuid.NewString()))
	p.wantRuns(t, testUUID(1), 0)
	for range 2 { // no server sends it, but nothing speaks against it
		p.deliver(resend(testUUID(1), deliveryTestType, asked.RequestID))
	}
	p.wantRuns(t, testUUID(1), 1)
}

// Whatever this process knows a command by, it does not say that it never
// accepted it, and does not give it up.
func TestNothingThisProcessKnowsIsGivenUp(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	id := func() string { return uuid.NewString() }
	ranUnrecorded, refused, cancelled, stored, waiting := id(), id(), id(), id(), id()
	p.handled.add(ranUnrecorded)
	p.handled.end(ranUnrecorded, "")
	p.handled.take(Command{ID: refused}, handledCommand{over: true, refusal: acceptanceNotRecordedError})
	p.handled.arrive(Command{ID: cancelled, Type: "run_script"}, false)
	if !p.handled.cancel(cancelled, id()) {
		t.Fatal("setup")
	}
	p.handled.depart(cancelled)
	mustPut(t, p.resultOutbox, testResult(stored)) // which the store does not list
	p.handled.arrive(Command{ID: waiting, Type: deliveryTestType}, false)
	defer p.handled.depart(waiting)

	lifecycle := newRequest("script_cancel", id()) // it would not have needed a record
	wantStates(t, api.ask(t, lifecycle), indeterminate)
	p.wantUnlisted(t, lifecycle.Commands[0].ID)

	ids := []string{ranUnrecorded, refused, cancelled, stored, waiting}
	wantStates(t, api.ask(t, newRequest(deliveryTestType, ids...)), indeterminate, indeterminate, indeterminate, finished, indeterminate)
	for _, id := range ids {
		p.wantUnlisted(t, id)
	}
	awaitCond(t, "the stored result", func() bool { return len(api.framesFor(stored)) == 1 })
}

func TestAnswerNeverRunsAnything(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	ids := newIDs(websocket.ReconcileCommandsPerRequest)
	for i, state := range api.ask(t, newRequest(deliveryTestType, ids...)) {
		if state != neverAccepted {
			t.Fatalf("%d: %s", i, state)
		}
		p.wantRuns(t, ids[i], 0)
		p.wantState(t, ids[i], cmdstore.StateDisowned)
	}
}

// A request and the original of the command it asks about, at the same moment,
// and then the re-send if there is to be one: the command runs once, whoever was
// first, and "never accepted" is said only of a command that did not run.
func TestRequestRacesTheOriginal(t *testing.T) {
	const rounds = 60
	unrecordable := func(call, _ string) error {
		if call == "Intake" {
			return errors.New("this one is not recorded")
		}
		return nil
	}
	for name, before := range map[string]func(call, id string) error{"recorded": nil, "without a record": unrecordable} {
		t.Run(name, func(t *testing.T) {
			p := startIntakeProcess(t, newRestAPI(t, 403).URL, t.TempDir(), nil)
			told := map[websocket.ReconcileState]int{}
			flush := time.Millisecond // how long it takes to give a command up
			for range rounds {
				p.store.hook(before, nil)
				id := uuid.NewString()
				req := newRequest(deliveryTestType, id)
				var original sync.WaitGroup
				wait := rand.N(3 * flush)
				original.Go(func() {
					time.Sleep(wait)
					p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType,
						// Where nothing was offered it runs without a record.
						AgentSession: p.store.Identity().SessionID, Reconcile: websocket.KnownReconcileOffer(before == nil)}))
				})
				time.Sleep(rand.N(flush))
				start := time.Now()
				state, _ := p.reconcileState(id, deliveryTestType, req.RequestID, p.store.Identity().StoreID, time.Now().Add(time.Minute))
				if took := time.Since(start); took > time.Millisecond { // else it did not come to that
					flush = min(took, 50*time.Millisecond)
				}
				told[state]++
				original.Wait()
				if state == neverAccepted {
					p.wantRuns(t, id, 0)
					p.store.hook(nil, nil)
					p.deliver(resend(id, deliveryTestType, req.RequestID))
				} else if state == indeterminate && p.runs.of(id) == 0 {
					continue // given up and never told: it ends at its deadline
				}
				p.wantRuns(t, id, 1)
			}
			t.Logf("answered %v", told)
			if told[neverAccepted] == 0 || told[neverAccepted] == rounds {
				t.Errorf("one of the two always came first: %v", told)
			}
		})
	}
}

// The two orders of that race that leave the least time, one after the other.
func TestOriginalThatArrivesWhileItIsGivenUp(t *testing.T) {
	setup := func(t *testing.T) (p *intakeAgentProcess, api *fakeAPI, id string, givenUp, goOn chan struct{}) {
		p, api = startReconciling(t, t.TempDir())
		id, givenUp, goOn = uuid.NewString(), make(chan struct{}), make(chan struct{})
		return p, api, id, givenUp, goOn
	}
	t.Run("and runs without a record", func(t *testing.T) {
		p, api, id, givenUp, goOn := setup(t)
		p.store.hook(func(call, _ string) error {
			if call == "Intake" {
				return errors.New("not recorded")
			}
			return nil
		}, func(call, _ string) {
			if call == "Disown" { // it is on disk, and nobody was told
				close(givenUp)
				<-goOn
			}
		})
		req := newRequest(deliveryTestType, id)
		api.writeFrame(t, req)
		<-givenUp
		if p.handled.take(Command{ID: id, Type: deliveryTestType}, handledCommand{}) != takenOn {
			t.Fatal("setup")
		}
		close(goOn)
		wantStates(t, statesOf(api.awaitAnswer(t, 0, req.RequestID)), indeterminate)
	})
	t.Run("and is decided on after the answer", func(t *testing.T) {
		p, api, id, _, goOn := setup(t)
		asked := make(chan struct{})
		req := newRequest(deliveryTestType, id)
		// The request finds nothing of it yet ...
		p.store.hook(func(call, _ string) error {
			switch call {
			case "Disown": // ... and it arrives while it is given up
				p.background(func() {
					p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}))
				})
				<-asked
			case "Intake":
				close(asked)
				<-goOn
				return errors.New("not recorded")
			}
			return nil
		}, nil)
		wantStates(t, api.ask(t, req), neverAccepted)
		ignored := p.ignoredCommands.Load()
		close(goOn)
		awaitCond(t, "the original to be ignored", func() bool { return p.ignoredCommands.Load() == ignored+1 })
		p.wantRuns(t, id, 0)
		p.store.hook(nil, nil)
		p.deliver(resend(id, deliveryTestType, req.RequestID))
		p.wantRuns(t, id, 1)
	})
}

// Only the identity the server knows can vouch, and it is the store that says at
// the end which one it had.
func TestRotationBetweenHelloAndAnswer(t *testing.T) {
	for name, when := range map[string]string{"before the request": "", "while the command is given up": "Disown"} {
		t.Run(name, func(t *testing.T) {
			p, api := startReconciling(t, t.TempDir())
			p.commandJournal.store.onSession = nil // it would reconnect
			told := api.awaitHello(t, 0)
			id := uuid.NewString()
			if when == "" {
				if err := p.store.Renew(); err != nil {
					t.Fatal(err)
				}
			} else {
				p.store.hook(func(call, _ string) error {
					if call == when {
						return p.store.Store.Renew()
					}
					return nil
				}, nil)
			}
			req := newRequest(deliveryTestType, id)
			wantStates(t, api.ask(t, req), indeterminate)
			if answer := api.awaitAnswer(t, 0, req.RequestID); answer.StoreID != told.StoreID {
				t.Fatalf("answered under %s, the hello named %s", answer.StoreID, told.StoreID)
			}
			p.wantDisowned(t, id, when != "")
		})
	}
}

// A disk that hangs costs the commands that would have to be given up, not the
// answer, nor the read pump, nor the commands that arrive.
func TestStalledDiskDuringAnAnswer(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	known, first, second := uuid.NewString(), uuid.NewString(), uuid.NewString()
	p.deliver(websocket.Command{ID: known, Type: deliveryTestType})
	p.reconciles.waitFor = time.Second
	resume := make(chan struct{})
	var hangs atomic.Int32
	p.store.hook(func(call, _ string) error {
		if call == "Disown" {
			hangs.Add(1)
			<-resume
		}
		return nil
	}, nil)

	req := newRequest(deliveryTestType, first, known, second)
	start := time.Now()
	api.writeFrame(t, req)
	if !probeReadPump(t, api) {
		t.Fatal("the read pump waits for the disk")
	}
	arrives := uuid.NewString()
	p.deliver(websocket.Command{ID: arrives, Type: deliveryTestType})
	p.wantRuns(t, arrives, 1)
	wantStates(t, statesOf(api.awaitAnswer(t, 0, req.RequestID)), indeterminate, finished, indeterminate)
	if took := time.Since(start); took > websocket.ReconcileAnswerTTL/2 {
		t.Fatalf("the answer took %v", took)
	}
	// The next request does not go and wait too.
	wantStates(t, api.ask(t, newRequest(deliveryTestType, second)), indeterminate)
	if n := hangs.Load(); n != 1 {
		t.Fatalf("%d calls wait for the disk", n)
	}

	// The late write gives the command up all the same. Nobody was told.
	close(resume)
	awaitCond(t, "the late write", func() bool { _, ok := p.store.Lookup(first); return ok })
	awaitCond(t, "the store to be free", func() bool { return !p.reconciles.hanging.Load() })
	wantStates(t, api.ask(t, newRequest(deliveryTestType, first, second)), indeterminate, neverAccepted)
}

// The time for an answer runs from the arrival of its request. One that had to
// wait for another gives nothing up any more: the server would drop its answer.
func TestRequestThatWaitedTooLongGivesNothingUp(t *testing.T) {
	if reconcileAnswerWait > websocket.ReconcileAnswerTTL-5*time.Second {
		t.Fatalf("an answer may take %v, the server takes it for %v", reconcileAnswerWait, websocket.ReconcileAnswerTTL)
	}
	p, api := startReconciling(t, t.TempDir())
	p.reconciles.waitFor = 500 * time.Millisecond
	entered, goOn := make(chan struct{}), make(chan struct{})
	p.reconciles.requests.Add(func() { close(entered); <-goOn }) // stands for a slow answer
	<-entered
	req := newRequest(deliveryTestType, uuid.NewString())
	api.writeFrame(t, req)
	awaitCond(t, "the request to be queued", func() bool { return p.reconciles.requests.Len() == 2 })
	time.Sleep(p.reconciles.waitFor + 50*time.Millisecond)
	close(goOn)
	wantStates(t, statesOf(api.awaitAnswer(t, 0, req.RequestID)), indeterminate)
	p.wantUnlisted(t, req.Commands[0].ID)
}

func TestTwoRequestsAtOnce(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	ids := newIDs(20)
	a, b := newRequest(deliveryTestType, ids...), newRequest(deliveryTestType, ids...)
	api.writeFrame(t, a)
	api.writeFrame(t, b)
	of, also := statesOf(api.awaitAnswer(t, 0, a.RequestID)), statesOf(api.awaitAnswer(t, 0, b.RequestID))
	for i, id := range ids {
		if of[i] != neverAccepted || also[i] != indeterminate {
			t.Fatalf("%s: %s and %s, want it given up for the first request only", id, of[i], also[i])
		}
		p.deliver(resend(id, deliveryTestType, b.RequestID))
		p.wantRuns(t, id, 0)
		p.deliver(resend(id, deliveryTestType, a.RequestID))
		p.wantRuns(t, id, 1)
	}
}

// What no honest server sends costs nothing but itself.
func TestHostileRequests(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	many := newRequest(deliveryTestType, newIDs(500)...)
	api.writeFrame(t, many)
	twice, other := uuid.NewString(), uuid.NewString()
	req := newRequest(deliveryTestType, twice, twice, other)
	req.Commands = append(req.Commands, websocket.ReconcileRequestItem{ID: twice, Type: "another"},
		websocket.ReconcileRequestItem{ID: "../../x", Type: deliveryTestType}, websocket.ReconcileRequestItem{})
	answer := func() websocket.ReconcileAnswer { api.writeFrame(t, req); return api.awaitAnswer(t, 0, req.RequestID) }()
	wantStates(t, statesOf(answer), neverAccepted, neverAccepted, indeterminate, indeterminate)
	if answer.Answers[0].ID != twice || answer.Answers[1].ID != other {
		t.Fatalf("answered %+v", answer.Answers)
	}
	if n := len(api.answersTo(t, 0, many.RequestID)); n != 0 {
		t.Fatal("answered a request for 500 commands")
	}
	for _, item := range many.Commands {
		p.wantUnlisted(t, item.ID)
	}
	// Two are used up of the ten in a window. The eight that are left are answered,
	// no more.
	var last websocket.ReconcileRequest
	for range 2*websocket.ReconcileRequestsPerWindow - 1 {
		last = newRequest(deliveryTestType, uuid.NewString())
		api.writeFrame(t, last)
		<-p.reconciles.requests.Flushed() // no more than a few may wait at once
		if !probeReadPump(t, api) {
			t.Fatal("the read pump stopped")
		}
		<-p.reconciles.requests.Flushed()
	}
	if !probeReadPump(t, api) {
		t.Fatal("the read pump stopped")
	}
	<-p.reconciles.requests.Flushed()
	awaitCond(t, "the answers", func() bool {
		return len(api.framesOf(t, 0, websocket.ReconcileAnswerType)) == 2*websocket.ReconcileRequestsPerWindow-1
	})
	p.wantUnlisted(t, last.Commands[0].ID)
}

// An answer belongs to the connection that asked. The command it was about to
// give up on a later one stays as it is.
func TestAnswerDoesNotMoveToTheNextConnection(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	first, second := uuid.NewString(), uuid.NewString()
	entered, goOn := make(chan struct{}), make(chan struct{})
	p.store.hook(func(call, _ string) error {
		if call == "Disown" {
			close(entered)
			<-goOn
		}
		return nil
	}, nil)
	stale := newRequest(deliveryTestType, first, second)
	api.writeFrame(t, stale)
	<-entered
	api.dropConnection()
	api.awaitHello(t, 1)
	p.store.hook(nil, nil)
	close(goOn)
	wantStates(t, api.ask(t, newRequest(deliveryTestType, first, second)), indeterminate, neverAccepted)
	if n := len(api.answersTo(t, 1, stale.RequestID)) + len(api.answersTo(t, 0, stale.RequestID)); n != 0 {
		t.Fatalf("%d answers to a request of a connection that is over", n)
	}
}

// A re-send is bound to its request and not to a connection: the agent runs it
// wherever it comes from, once. (The server sends it on the one that answered.)
func TestRedeliveryForThisRequestRunsOnce(t *testing.T) {
	p, api := startReconciling(t, t.TempDir())
	id := uuid.NewString()
	req := newRequest(deliveryTestType, id)
	wantStates(t, api.ask(t, req), neverAccepted)
	api.dropConnection()
	api.awaitHello(t, 1)
	api.writeFrame(t, map[string]any{"id": id, "type": deliveryTestType})                                   // the original
	api.writeFrame(t, map[string]any{"id": id, "type": deliveryTestType, "redeliveryOf": uuid.NewString()}) // for another request
	awaitCond(t, "both to be ignored", func() bool { return p.ignoredCommands.Load() == 2 })
	p.wantRuns(t, id, 0)
	for range 3 {
		api.writeFrame(t, map[string]any{"id": id, "type": deliveryTestType, "redeliveryOf": req.RequestID})
	}
	awaitCond(t, "the result", func() bool { return len(api.framesFor(id)) >= 1 })
	p.awaitOver(t, id) // a second delivery can send the stored result before the record is closed
	wantStates(t, api.ask(t, newRequest(deliveryTestType, id)), finished)
	p.wantRuns(t, id, 1)
}

// --- the results owed ---

// A finished command is owed its result, once at a time: not beside the replay of
// the connect, nor while the server has yet to answer for it.
func TestOwedResultsAreSentOnceAndPaced(t *testing.T) {
	root := t.TempDir()
	early := newIDs(15)
	seed := startIntakeProcess(t, "", root, nil)
	for _, id := range early {
		seed.deliver(websocket.Command{ID: id, Type: deliveryTestType})
	}
	seed.answers.Wait()
	<-seed.commandJournal.cleaner.Flushed()
	seed.commandJournal.CloseStore()

	p, api := startReconciling(t, root) // which replays them
	late := newIDs(5)
	for _, id := range late { // stored, and never sent
		putCommand(t, p, caseCommand{ID: id, Type: deliveryTestType, State: "finished"})
	}
	ids := append(slices.Clone(early), late...)
	for _, ids := range [][]string{late, ids} {
		wantStates(t, api.ask(t, newRequest(deliveryTestType, ids...)), slices.Repeat([]websocket.ReconcileState{finished}, len(ids))...)
	}
	awaitCond(t, "every result", func() bool {
		return !slices.ContainsFunc(ids, func(id string) bool { return len(api.framesFor(id)) == 0 })
	})
	<-p.reconciles.replays.Flushed()
	if !probeReadPump(t, api) {
		t.Fatal("the read pump stopped")
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	seen := map[string]time.Time{}
	for i, frame := range api.wsFrames {
		if _, again := seen[frame.CommandID]; again && slices.Contains(ids, frame.CommandID) {
			t.Fatalf("%s was sent twice", frame.CommandID)
		}
		seen[frame.CommandID] = api.wsAt[i]
	}
	for _, id := range late {
		if seen[id].Before(seen[early[len(early)-1]]) {
			t.Fatal("the results owed go out beside the replay of the connect, at twice the pace")
		}
	}
	if took := seen[late[4]].Sub(seen[late[0]]); took < 4*replayInterval*8/10 {
		t.Fatalf("five results in %v, want one in %v", took, replayInterval)
	}
}
