package websocket

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// sessionServer records the session header of every upgrade and sends each new
// connection one command, named after its number.
type sessionServer struct {
	*httptest.Server
	headers chan []string
	// silent: the welcome offers nothing.
	silent atomic.Bool
}

func newSessionServer(t *testing.T) *sessionServer {
	t.Helper()
	s := &sessionServer{headers: make(chan []string, 16)}
	var n atomic.Int32
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := testUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		s.headers <- r.Header.Values(AgentSessionHeader)
		capabilities := []string{CommandReconcileCapability}
		if s.silent.Load() {
			capabilities = nil
		}
		_ = conn.WriteJSON(map[string]any{"type": "connected", "capabilities": capabilities})
		_ = conn.WriteJSON(map[string]any{"id": string(rune('0' + n.Add(1))), "type": "x", "agentSession": "forged", "AgentSession": "forged", "Reconcile": map[string]any{}})
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *sessionServer) wantHeader(t *testing.T, want ...string) {
	t.Helper()
	select {
	case got := <-s.headers:
		if len(got) != len(want) || (len(want) == 1 && got[0] != want[0]) {
			t.Fatalf("%s = %q, want %q", AgentSessionHeader, got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no connection")
	}
}

func startSessionClient(t *testing.T, url string, session func() string) (*Client, <-chan Command) {
	t.Helper()
	commands := make(chan Command, 16)
	c := newTestClient(url, func(cmd Command) CommandResult {
		commands <- cmd
		return CommandResult{Status: "duplicate"}
	})
	c.SessionID = session
	go c.Start()
	t.Cleanup(c.Stop)
	return c, commands
}

func wantCommand(t *testing.T, commands <-chan Command, id, session string) {
	t.Helper()
	select {
	case got := <-commands:
		if got.ID != id || got.AgentSession != session {
			t.Fatalf("command %+v, want id %s delivered to session %q", got, id, session)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no command")
	}
}

func TestUpgradeRequestCarriesSessionHeader(t *testing.T) {
	srv := newSessionServer(t)
	_, commands := startSessionClient(t, srv.URL, func() string { return "session-1" })
	srv.wantHeader(t, "session-1")
	wantCommand(t, commands, "1", "session-1") // and not what the frame claims
}

// Without a store there is no session to name: the server then knows that it
// does not know who got a command.
func TestNoSessionMeansNoHeader(t *testing.T) {
	for name, session := range map[string]func() string{"no hook": nil, "no session": func() string { return "" }} {
		t.Run(name, func(t *testing.T) {
			srv := newSessionServer(t)
			_, commands := startSessionClient(t, srv.URL, session)
			srv.wantHeader(t)
			wantCommand(t, commands, "1", "")
		})
	}
}

func TestChangedSessionReconnectsAndIsAnnounced(t *testing.T) {
	srv := newSessionServer(t)
	var session atomic.Value
	session.Store("session-1")
	c, commands := startSessionClient(t, srv.URL, func() string { return session.Load().(string) })
	srv.wantHeader(t, "session-1")
	wantCommand(t, commands, "1", "session-1")

	c.ReconnectIfSessionChanged() // it has not
	select {
	case <-srv.headers:
		t.Fatal("reconnected although the session is the one announced")
	case <-time.After(1500 * time.Millisecond):
	}

	session.Store("session-2")
	c.ReconnectIfSessionChanged()
	srv.wantHeader(t, "session-2")
	wantCommand(t, commands, "2", "session-2")

	session.Store("") // the store stopped recording
	c.ReconnectIfSessionChanged()
	srv.wantHeader(t)
	wantCommand(t, commands, "3", "")
}

// The session can change while a dial that announced the old one is under way.
// Nobody finds a connection to drop then, so the dial itself has to notice.
func TestSessionThatChangesDuringADialIsAnnounced(t *testing.T) {
	srv := newSessionServer(t)
	var session atomic.Value
	session.Store("session-1")
	c := newTestClient(srv.URL, noopHandler)
	c.SessionID = func() string { return session.Load().(string) }
	changed := false
	c.testHooks.beforeInstall = func() {
		if !changed {
			changed = true
			session.Store("session-2")
			c.ReconnectIfSessionChanged() // finds no connection
		}
	}
	go c.Start()
	t.Cleanup(c.Stop)
	srv.wantHeader(t, "session-1")
	srv.wantHeader(t, "session-2")
}

// Each command says whether the connection that brought it offered reconcile,
// and the client whether the last one did.
func TestReconcileOfferIsNotedPerDelivery(t *testing.T) {
	srv := newSessionServer(t)
	c, commands := startSessionClient(t, srv.URL, func() string { return "session-1" })
	want := func(offered bool) {
		t.Helper()
		select {
		case cmd := <-commands:
			if got, last := cmd.Reconcile.Offered(), c.LastReconcileOffer().Offered(); got != offered || last != offered {
				t.Fatalf("command: %v, last welcome: %v; want %v", got, last, offered)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("no command")
		}
	}
	want(true)
	srv.silent.Store(true)
	c.ForceReconnect()
	if !c.LastReconcileOffer().Offered() {
		t.Fatal("the last welcome is forgotten with its connection")
	}
	want(false)
}

// A server that offers no reconcile has no use for a new session.
func TestChangedSessionDoesNotReconnectWithoutReconcile(t *testing.T) {
	srv := newSessionServer(t)
	srv.silent.Store(true)
	var session atomic.Value
	session.Store("session-1")
	c, commands := startSessionClient(t, srv.URL, func() string { return session.Load().(string) })
	srv.wantHeader(t, "session-1")
	wantCommand(t, commands, "1", "session-1")
	session.Store("session-2")
	if c.ReconnectIfSessionChanged() || !c.IsConnected() {
		t.Fatal("dropped the connection")
	}
}
