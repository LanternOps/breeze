package heartbeat

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/websocket"
)

// The server hands commands to a connection, and notes for reconcile that it did,
// before it writes the welcome that offers it (agentWs.ts, onOpen). An adversarial
// review of #14810 ran such a command twice: without a record at first, and again
// after a restart, as the re-send of a command the store did not list.

// slowWelcome is a server that says welcome when told to.
type slowWelcome struct {
	*httptest.Server
	mu    sync.Mutex
	conns []*gwebsocket.Conn
}

func newSlowWelcome(t *testing.T) *slowWelcome {
	t.Helper()
	s := &slowWelcome{}
	up := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/ws") {
			w.WriteHeader(403)
			return
		}
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.conns = append(s.conns, conn)
		s.mu.Unlock()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *slowWelcome) upgrades() int { s.mu.Lock(); defer s.mu.Unlock(); return len(s.conns) }

func (s *slowWelcome) write(t *testing.T, frame map[string]any) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.conns[len(s.conns)-1].WriteJSON(frame); err != nil {
		t.Fatal(err)
	}
}

func (s *slowWelcome) welcome(t *testing.T, capabilities ...string) {
	t.Helper()
	s.write(t, map[string]any{"type": "connected", "capabilities": capabilities})
}

func TestCommandBeforeTheWelcomeWaitsForIt(t *testing.T) {
	for name, tc := range map[string]struct {
		then func(t *testing.T, api *slowWelcome)
		// waits is how long a command may wait for a record or a welcome.
		waits time.Duration
		runs  int
	}{
		"the server offers reconcile": {func(t *testing.T, api *slowWelcome) {
			api.welcome(t, websocket.CommandReconcileCapability)
		}, time.Minute, 0},
		"the server offers none":  {func(t *testing.T, api *slowWelcome) { api.welcome(t) }, time.Minute, 1},
		"the server says nothing": {func(*testing.T, *slowWelcome) {}, 500 * time.Millisecond, 1},
	} {
		for _, path := range []string{"websocket", "heartbeat"} {
			for _, fault := range []string{"full", "hanging"} {
				t.Run(name+", "+path+", "+fault, func(t *testing.T) {
					api := newSlowWelcome(t)
					p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
					p.commandJournal.store.wait = tc.waits
					session := p.commandJournal.Session()
					if fault == "full" {
						p.store.hook(storeFull, nil)
					} else {
						// Only a welcome that offers reconcile has to come in time.
						p.commandJournal.store.setWait(500 * time.Millisecond)
						if tc.runs == 0 {
							p.commandJournal.store.setWait(4 * time.Second)
						}
						p.stall(t)
					}
					wait := p.commandJournal.store.wait
					connectWS(t, p.Heartbeat, api.URL)
					awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
					id, start := uuid.NewString(), time.Now()
					if path == "websocket" {
						api.write(t, map[string]any{"id": id, "type": deliveryTestType})
					} else {
						taken := make(chan struct{})
						go func() {
							defer close(taken)
							p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: session}})
						}()
						defer func() { <-taken }()
					}
					time.Sleep(200 * time.Millisecond)
					if _, decided := p.handled.get(id); decided && time.Since(start) < wait {
						t.Fatal("decided before the welcome")
					}
					tc.then(t, api)
					p.awaitOver(t, id)
					p.wantRuns(t, id, tc.runs)
				})
			}
		}
	}
}

// A disk known to be stuck does not cut the wait short for a command that turns
// out to need its record.
func TestCommandBeforeTheWelcomeOutwaitsAStuckDisk(t *testing.T) {
	api := newSlowWelcome(t)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.wait = 2 * time.Second
	connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
	release := p.stall(t)
	p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType}) // finds out
	awaitCond(t, "the disk to count as stuck", p.commandJournal.store.isStalled)
	id := uuid.NewString()
	api.write(t, map[string]any{"id": id, "type": deliveryTestType})
	time.Sleep(50 * time.Millisecond)
	api.welcome(t, websocket.CommandReconcileCapability)
	time.Sleep(p.commandJournal.store.wait + 300*time.Millisecond)
	release()
	p.awaitOver(t, id)
	p.wantRuns(t, id, 1)
	if _, ok := p.store.Lookup(id); !ok {
		t.Fatal("it ran without a record")
	}
}

// A connection that ends before its welcome leaves the question open for good.
// What it brought may have been noted for reconcile.
func TestCommandOfAConnectionThatNeverSaidWelcome(t *testing.T) {
	api := newSlowWelcome(t)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	taken := make(chan struct{})
	p.store.hook(func(call, id string) error {
		if call == "Intake" {
			close(taken)
		}
		return storeFull(call, id)
	}, nil)
	connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
	id := uuid.NewString()
	api.write(t, map[string]any{"id": id, "type": deliveryTestType})
	<-taken
	api.mu.Lock()
	_ = api.conns[0].Close()
	api.mu.Unlock()
	p.awaitOver(t, id)
	p.wantRuns(t, id, 0)
}

// The welcome counts that is known when the write fails, not when it began.
func TestWelcomeDuringTheWriteThatFails(t *testing.T) {
	api := newSlowWelcome(t)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	session := p.commandJournal.Session()
	entered, fail := make(chan struct{}), make(chan struct{})
	p.store.hook(func(call, _ string) error {
		if call != "Intake" {
			return nil
		}
		close(entered)
		<-fail
		return storeFull(call, "")
	}, nil)
	ws := connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the upgrade", func() bool { return api.upgrades() == 1 })
	id := uuid.NewString()
	taken := make(chan struct{})
	go func() {
		defer close(taken)
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: session}})
	}()
	<-entered
	api.welcome(t, websocket.CommandReconcileCapability)
	awaitCond(t, "the welcome", func() bool { return ws.LastReconcileOffer().Offered() })
	close(fail)
	<-taken
	p.awaitOver(t, id)
	p.wantRuns(t, id, 0)
}

// recovers lets the disk work again and returns when the store is trusted.
func (p *intakeAgentProcess) recovers(t *testing.T) {
	t.Helper()
	p.store.hook(nil, nil)
	awaitCond(t, "a session", func() bool {
		p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType})
		return p.commandJournal.Session() != ""
	})
}

// Whatever comes after it, and on whatever path it came, an unrecorded run under
// the store's session has the store take a new identity.
func TestUnrecordedRunIsNotForgotten(t *testing.T) {
	start := func(t *testing.T) (*intakeAgentProcess, *restAPI) {
		p, api := startConnected(t) // offers nothing, so its connection outlives a change of session
		guard := p.commandJournal.store
		guard.resumeAfter, guard.resumeMax = 50*time.Millisecond, 50*time.Millisecond
		return p, api
	}
	poll := func(t *testing.T, p *intakeAgentProcess, session string) {
		t.Helper()
		id := uuid.NewString()
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: session}})
		p.awaitOver(t, id)
		p.wantRuns(t, id, 1)
	}
	gone := func(t *testing.T, p *intakeAgentProcess, session string) {
		t.Helper()
		if lineage := p.store.Identity().Lineage; slices.Contains(lineage, session) {
			t.Fatalf("the store still answers for %s: %v", session, lineage)
		}
	}
	t.Run("another one under an earlier session follows", func(t *testing.T) {
		p, api := start(t)
		first := p.commandJournal.Session()
		p.store.hook(storeFull, nil)
		poll(t, p, first)
		p.recovers(t)
		second := p.commandJournal.Session()
		if second == first {
			t.Fatal("setup: no new identity")
		}
		p.store.hook(storeFull, nil)
		poll(t, p, second)
		old := uuid.NewString()
		api.write(t, map[string]any{"id": old, "type": deliveryTestType}) // still under the first
		p.awaitOver(t, old)
		p.recovers(t)
		gone(t, p, second)
	})
	t.Run("a second delivery is the one with the session", func(t *testing.T) {
		p, _ := start(t)
		session := p.commandJournal.Session()
		p.store.hook(func(string, string) error { return storeFull("Intake", "") }, nil)
		id := uuid.NewString()
		p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: session}})
		<-p.polled.Flushed()
		p.answers.Wait()
		p.recovers(t)
		p.wantRuns(t, id, 1)
		gone(t, p, session)
	})
}
