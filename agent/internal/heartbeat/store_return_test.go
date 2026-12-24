package heartbeat

import (
	"errors"
	"net"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/terminal"
	"github.com/breeze-rmm/agent/internal/tunnel"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// #15086: an agent that gets no command finds out by itself that its store works
// again, and offers reconcile again.

// idleAgent is connected to a server that offers reconcile and has said hello. It
// looks often after its store, and trusts it again soon.
func idleAgent(t *testing.T) (*intakeAgentProcess, *sessionLog) {
	t.Helper()
	api := newSessionLog(t, false)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.reconciles.lookEvery = 5 * time.Millisecond
	p.commandJournal.store.resumeAfter = 50 * time.Millisecond
	// As the constructor does: the agent looks at them once it is connected.
	p.terminalMgr, p.tunnelMgr = terminal.NewManager(), tunnel.NewManager(false)
	connectWS(t, p.Heartbeat, api.URL)
	if hello := api.awaitHello(t, 0); hello.Degraded {
		t.Fatalf("setup: hello %+v", hello)
	}
	return p, api
}

// failOneRecord has the server hand over a command that cannot be recorded, on a
// disk that does not work until it is healed.
func failOneRecord(t *testing.T, p *intakeAgentProcess, api *sessionLog) (heal func()) {
	t.Helper()
	p.store.hook(func(call, _ string) error {
		if call == "Renew" || call == "Recover" {
			return errors.New("no space left on device")
		}
		return storeFull(call, "")
	}, nil)
	id := uuid.NewString()
	api.write(t, map[string]any{"id": id, "type": deliveryTestType})
	awaitCond(t, "the refusal", func() bool { return len(api.framesFor(id)) >= 1 })
	p.wantRuns(t, id, 0)
	return func() { p.store.hook(nil, nil) }
}

func TestIdleAgentOffersReconcileAgainAfterAFailedRecord(t *testing.T) {
	p, api := idleAgent(t)
	before := p.store.Identity()
	heal := failOneRecord(t, p, api)
	awaitCond(t, "a connection without a session", func() bool { return api.connections() == 2 })
	time.Sleep(200 * time.Millisecond)
	if p.commandJournal.Session() != "" || api.connections() != 2 {
		t.Fatal("trusted again on a disk that does not work")
	}

	heal()
	hello := api.awaitHello(t, 2)
	after := p.store.Identity()
	if got := api.seen(); !slices.Equal(got, []string{before.SessionID, "", after.SessionID}) {
		t.Fatalf("connected under %q", got)
	}
	if hello.Degraded || hello.StoreID != after.StoreID || hello.SessionID != after.SessionID ||
		after.StoreID == before.StoreID || slices.Contains(hello.Lineage, before.SessionID) {
		t.Fatalf("hello %+v, the store was %+v", hello, before)
	}
	wantStates(t, api.ask(t, newRequest(deliveryTestType, uuid.NewString())), neverAccepted)
}

// A write that is not the record of a new command can fail too, and that leaves
// the session and the connection as they are.
func TestIdleAgentCanAnswerAgainAfterAnyFailedWrite(t *testing.T) {
	p, api := idleAgent(t)
	var broken atomic.Bool
	broken.Store(true)
	p.store.hook(func(call, _ string) error {
		if broken.Load() {
			p.store.degraded.Store(true)
			return errors.New("no space left on device")
		}
		return nil
	}, nil)
	wantStates(t, api.ask(t, newRequest(deliveryTestType, uuid.NewString())), indeterminate) // it cannot give it up
	broken.Store(false)
	awaitCond(t, "the store to write again", func() bool { return !p.store.Degraded() })
	wantStates(t, api.ask(t, newRequest(deliveryTestType, uuid.NewString())), neverAccepted)
	if hellos, conns := len(api.hellos(t, 0)), api.connections(); hellos != 1 || conns != 1 {
		t.Fatalf("%d hellos on %d connections, want one on one", hellos, conns)
	}
}

// The server ends a tunnel whose agent is away as data comes for it. The reconnect
// that only brings a session back can wait until nobody uses the connection.
func TestReconnectForASessionWaitsForAnOpenTunnel(t *testing.T) {
	t.Run("until it is closed", func(t *testing.T) {
		testHeldReconnect(t, func(p *intakeAgentProcess, tunnelID string) { p.tunnelMgr.CloseTunnel(tunnelID) })
	})
	t.Run("but not for ever", func(t *testing.T) {
		testHeldReconnect(t, func(p *intakeAgentProcess, _ string) {
			guard := p.commandJournal.store
			guard.mu.Lock()
			defer guard.mu.Unlock()
			guard.sessionSince = guard.sessionSince.Add(-sessionHoldMax)
		})
	})
}

func testHeldReconnect(t *testing.T, letGo func(p *intakeAgentProcess, tunnelID string)) {
	p, api := idleAgent(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	heal := failOneRecord(t, p, api)
	awaitCond(t, "a connection without a session", func() bool { return api.connections() == 2 })
	open := uuid.NewString()
	if err := p.tunnelMgr.OpenTunnel(open, "127.0.0.1", listener.Addr().(*net.TCPAddr).Port, "proxy",
		func(string, []byte, <-chan struct{}) {}, nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.tunnelMgr.Stop)

	heal()
	awaitCond(t, "the session", func() bool { return p.commandJournal.Session() != "" })
	time.Sleep(sessionAnnounceDelay + 2*time.Second) // the client waits up to a second as well
	if n := api.connections(); n != 2 {
		t.Fatalf("%d connections while a tunnel is open", n)
	}
	letGo(p, open)
	if hello := api.awaitHello(t, 2); hello.SessionID != p.commandJournal.Session() {
		t.Fatalf("hello %+v", hello)
	}
}

// A disk that is full on and off, and an agent that tries it as often as it may:
// each return takes twice as long as the last.
func TestFlappingDiskOfAnIdleAgentCostsABoundedNumberOfReconnects(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), nil)
	guard := p.commandJournal.store
	guard.resumeAfter, guard.resumeMax = 20*time.Millisecond, time.Hour
	var changes atomic.Int32 // each is a reconnect at most
	guard.onSession = func() { changes.Add(1) }
	const lasts = 2 * time.Second
	for start := time.Now(); time.Since(start) < lasts; time.Sleep(time.Millisecond) {
		if guard.Session() != "" {
			guard.noteStall()
		}
		guard.mend(time.Millisecond)
	}
	// 20 ms * (1+2+4+...) reaches 2 s with the seventh pause. A return is seen as two
	// changes, one for the identity and one for the trust in it, which the delay of
	// announceSession makes one reconnect.
	if n := changes.Load(); n < 4 || n > 3*8 {
		t.Fatalf("%d changes of the session in %v", n, lasts)
	}
	guard.mu.Lock()
	defer guard.mu.Unlock()
	if guard.pause < 160*time.Millisecond {
		t.Fatalf("the pause is still %v", guard.pause)
	}
}

// What fails while the store takes its new identity counts: it is not trusted on
// the strength of a write that came before.
func TestFailureDuringTheReturnKeepsTheSessionBack(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), nil)
	guard := p.commandJournal.store
	guard.resumeAfter = 50 * time.Millisecond
	renewals := 0
	p.store.hook(nil, func(call, _ string) {
		if call == "Renew" {
			if renewals++; renewals == 1 {
				guard.noteStall()
			}
		}
	})
	guard.noteStall()
	trusted := time.Now()
	awaitCond(t, "the session", func() bool { guard.mend(time.Millisecond); return guard.Session() != "" })
	if renewals != 2 || time.Since(trusted) < 2*guard.resumeAfter {
		t.Fatalf("trusted after %d renewals and %v", renewals, time.Since(trusted))
	}
}

// Whatever is under way under the old session as the store takes a new identity
// ends as it would have, and the new one never answers for the old.
func TestRunUnderWayWhileTheStoreTakesANewIdentity(t *testing.T) {
	started, finish := make(chan struct{}, 2), make(chan struct{})
	end := sync.OnceFunc(func() { close(finish) })
	api := newSessionLog(t, false)
	p := startIntakeProcess(t, api.URL, t.TempDir(), func(Command) tools.CommandResult {
		started <- struct{}{}
		<-finish
		return completed()
	})
	t.Cleanup(end)
	p.pool = workerpool.New(2, 64)
	p.reconciles.lookEvery = 5 * time.Millisecond
	guard := p.commandJournal.store
	guard.resumeAfter = 50 * time.Millisecond
	connectWS(t, p.Heartbeat, api.URL)
	api.awaitHello(t, 0)
	old := p.commandJournal.Session()

	recorded, unrecorded := uuid.NewString(), uuid.NewString()
	api.write(t, map[string]any{"id": recorded, "type": deliveryTestType})
	<-started
	p.store.hook(storeFull, nil)
	p.background(func() { p.handOverWithoutOffer(unrecorded, old) }) // by a process that offers nothing
	<-started
	p.store.hook(nil, nil)
	var hello websocket.ReconcileHello
	awaitCond(t, "a hello under a new session", func() bool {
		hellos := api.hellos(t, api.connections()-1)
		if len(hellos) > 0 {
			hello = hellos[0]
		}
		return len(hellos) > 0 && hello.SessionID != old
	})
	if hello.SessionID != p.commandJournal.Session() || slices.Contains(hello.Lineage, old) {
		t.Fatalf("hello %+v still answers for %s", hello, old)
	}
	wantStates(t, api.ask(t, newRequest(deliveryTestType, recorded, unrecorded)), running, indeterminate)
	end()
	awaitCond(t, "the result on the new connection", func() bool { return len(api.framesFor(recorded)) >= 1 })
	p.awaitOver(t, recorded, unrecorded)
	p.wantClosed(t, recorded)
	p.wantClosed(t, unrecorded)
	if slices.Contains(p.store.Identity().Lineage, old) {
		t.Fatal("the old session came back")
	}
}

// How often a store is tried that goes on failing.
func TestTriesOfAFailingStoreGetRarer(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), nil)
	guard := p.commandJournal.store
	var tries atomic.Int32
	p.store.hook(func(call, _ string) error {
		if call == "Recover" || call == "Renew" {
			tries.Add(1)
			return errors.New("no space left on device")
		}
		return nil
	}, nil)
	set := func(change func()) { guard.mu.Lock(); defer guard.mu.Unlock(); change() }
	look := func(want int32, when string) {
		t.Helper()
		guard.mend(storeLookEvery)
		p.awaitTry(t)
		if n := tries.Load(); n != want {
			t.Fatalf("%d tries %s, want %d", n, when, want)
		}
	}

	p.store.degraded.Store(true)
	for i, pause := range []time.Duration{10, 20, 40, 80, 160, 320, 600, 600} {
		look(int32(i+1), "when one is due")
		look(int32(i+1), "right after one")
		set(func() {
			if left := time.Until(guard.nextTry); left > pause*time.Second || left < (pause-5)*time.Second {
				t.Errorf("try %d: the next one in %v, want %v", i+1, left, pause*time.Second)
			}
			guard.nextTry = time.Now()
		})
	}
	p.store.degraded.Store(false)
	look(8, "of a store that works")
	p.store.degraded.Store(true)
	look(9, "at once after a new failure")

	// One that is not trusted has to go without a failure for a while each time,
	// whoever asks.
	tries.Store(0)
	guard.noteStall()
	due := func() { set(func() { guard.nextTry = time.Time{} }) }
	for i := range int32(2) {
		due()
		look(i, "too soon after a failure")
		guard.noteIntake(cmdstore.Run, nil)
		look(i, "too soon after a failure")
		set(func() { guard.failedAt = guard.failedAt.Add(-guard.pause) })
		due()
		look(i+1, "after the pause")
	}
}

// A session is withdrawn at once, whatever uses the connection: until then every
// command that cannot be recorded is refused. It has to be one that the store took
// in this process, as only the reconnect for such a one is ever held back.
func TestReconnectThatWithdrawsASessionDoesNotWait(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a pty")
	}
	p, api := idleAgent(t)
	first := p.commandJournal.Session()
	failOneRecord(t, p, api)()
	awaitCond(t, "a hello under a new session", func() bool {
		hellos := api.hellos(t, api.connections()-1)
		return len(hellos) > 0 && hellos[0].SessionID != first
	})
	if err := p.terminalMgr.StartSession(uuid.NewString(), 80, 24, "/bin/sh", func([]byte) {}, func(error) {}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.terminalMgr.CloseAll)
	before := len(api.seen())
	failOneRecord(t, p, api)
	awaitCond(t, "a connection without a session", func() bool { return len(api.seen()) > before })
	if got := api.seen()[before]; got != "" {
		t.Fatalf("connected under %q", got)
	}
	if !p.relaysRemoteSession() {
		t.Fatal("setup: the terminal is not open")
	}
}
