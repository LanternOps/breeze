package websocket

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

// reconcilePeer is a server under the test's own hand.
type reconcilePeer struct {
	*httptest.Server
	conns  chan *websocket.Conn
	frames chan map[string]any
}

func newReconcilePeer(t *testing.T) *reconcilePeer {
	t.Helper()
	s := &reconcilePeer{conns: make(chan *websocket.Conn, 4), frames: make(chan map[string]any, 64)}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := testUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		s.conns <- conn
		for {
			var frame map[string]any
			if err := conn.ReadJSON(&frame); err != nil {
				return
			}
			s.frames <- frame
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *reconcilePeer) next(t *testing.T) map[string]any {
	t.Helper()
	select {
	case frame := <-s.frames:
		return frame
	case <-time.After(10 * time.Second):
		t.Fatal("no frame")
		return nil
	}
}

// wantSilence is for frames that must not come: the pong to a ping sent now would
// come after them.
func (s *reconcilePeer) wantSilence(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	write(t, conn, map[string]any{"type": "ping"})
	if frame := s.next(t); frame["type"] != "pong" {
		t.Fatalf("sent %v", frame)
	}
}

func write(t *testing.T, conn *websocket.Conn, frame any) {
	t.Helper()
	if err := conn.WriteJSON(frame); err != nil {
		t.Fatal(err)
	}
}

func welcome(t *testing.T, conn *websocket.Conn, capabilities ...string) {
	t.Helper()
	write(t, conn, map[string]any{"type": "connected", "capabilities": capabilities})
}

type handedOn struct {
	conn *ReconcileConn
	req  ReconcileRequest
}

func startReconcileClient(t *testing.T) (c *Client, peer *reconcilePeer, offers chan *ReconcileConn, requests chan handedOn) {
	t.Helper()
	peer = newReconcilePeer(t)
	offers, requests = make(chan *ReconcileConn, 8), make(chan handedOn, 64)
	c = newTestClient(peer.URL, func(cmd Command) CommandResult {
		t.Errorf("a frame ran as a command: %+v", cmd)
		return CommandResult{Status: "duplicate"}
	})
	c.SessionID = func() string { return "session-1" }
	c.OnReconcileOffered = func(conn *ReconcileConn) {
		if err := conn.SendHello(ReconcileHello{StoreID: "store-1", SessionID: conn.Session(), Lineage: []string{conn.Session()}}); err != nil {
			t.Error(err)
		}
		if conn.SendHello(ReconcileHello{}) == nil {
			t.Error("a second hello on one connection")
		}
		offers <- conn
	}
	c.OnReconcileRequest = func(conn *ReconcileConn, req ReconcileRequest) { requests <- handedOn{conn, req} }
	go c.Start()
	t.Cleanup(c.Stop)
	return c, peer, offers, requests
}

func requestFor(n int) ReconcileRequest {
	req := ReconcileRequest{Type: ReconcileRequestType, RequestID: uuid.NewString(), Commands: []ReconcileRequestItem{}}
	for range n {
		req.Commands = append(req.Commands, ReconcileRequestItem{ID: uuid.NewString(), Type: "x"})
	}
	return req
}

func TestOneHelloForAConnectionThatOffersReconcile(t *testing.T) {
	c, peer, offers, _ := startReconcileClient(t)
	conn := <-peer.conns
	peer.wantSilence(t, conn) // not before the welcome
	welcome(t, conn, CommandReconcileCapability)
	hello := peer.next(t)
	if hello["type"] != ReconcileHelloType || hello["protocol"] != float64(ReconcileProtocol) || hello["sessionId"] != "session-1" || len(hello) != 6 {
		t.Fatalf("hello %v", hello)
	}
	welcome(t, conn, CommandReconcileCapability)
	peer.wantSilence(t, conn)
	first := <-offers

	c.ForceReconnect()
	conn = <-peer.conns
	select {
	case <-first.Ended():
	case <-time.After(10 * time.Second):
		t.Fatal("the first connection never ended")
	}
	welcome(t, conn) // this server does not offer it
	peer.wantSilence(t, conn)
	if len(offers) != 0 {
		t.Fatal("an offer nobody made")
	}
}

func TestRequestsTheServerCannotMeanAreNotHandedOn(t *testing.T) {
	_, peer, _, requests := startReconcileClient(t)
	conn := <-peer.conns
	write(t, conn, requestFor(1)) // before the hello
	welcome(t, conn, CommandReconcileCapability)
	peer.next(t)

	noUUID := requestFor(1)
	noUUID.RequestID = "{" + noUUID.RequestID + "}"
	withID, err := json.Marshal(requestFor(1))
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range []any{requestFor(0), requestFor(ReconcileCommandsPerRequest + 1), noUUID} {
		write(t, conn, frame)
	}
	for range reconcileRequestsTaken - 5 {
		write(t, conn, requestFor(0))
	}
	good := []ReconcileRequest{requestFor(ReconcileCommandsPerRequest)}
	write(t, conn, good[0]) // the tenth
	write(t, conn, requestFor(1))
	var asCommand map[string]any
	if err := json.Unmarshal(withID, &asCommand); err != nil {
		t.Fatal(err)
	}
	asCommand["id"] = uuid.NewString() // whatever it holds, it is not a command
	write(t, conn, asCommand)
	peer.wantSilence(t, conn)
	if n := len(requests); n != 1 {
		t.Fatalf("%d requests handed on, want 1", n)
	}
	got := <-requests
	if got.req.RequestID != good[0].RequestID || len(got.req.Commands) != ReconcileCommandsPerRequest || got.conn.StoreID() != "store-1" {
		t.Fatalf("handed on %+v", got)
	}
}

// After a hello that said the store cannot write, one more may say that it can.
func TestSecondHelloOnlyAfterADegradedOneOfTheSameStore(t *testing.T) {
	c := newTestClient("http://unused", nil)
	degraded := ReconcileHello{StoreID: "store-1", SessionID: "session-1", Degraded: true}
	healthy := degraded
	healthy.Degraded = false
	other := healthy
	other.StoreID = "store-2"
	for name, tc := range map[string]struct {
		hellos []ReconcileHello
		sent   []bool
	}{
		"healthy again":          {[]ReconcileHello{degraded, healthy, healthy, degraded}, []bool{true, true, false, false}},
		"healthy from the start": {[]ReconcileHello{healthy, healthy, degraded}, []bool{true, false, false}},
		"still degraded":         {[]ReconcileHello{degraded, degraded, healthy}, []bool{true, false, true}},
		"another store":          {[]ReconcileHello{degraded, other, healthy}, []bool{true, false, true}},
	} {
		r := &ReconcileConn{client: c, session: "session-1", ended: make(chan struct{})}
		for i, hello := range tc.hellos {
			if err := r.SendHello(hello); (err == nil) != tc.sent[i] {
				t.Errorf("%s: hello %d: %v, want sent: %v", name, i+1, err, tc.sent[i])
			}
		}
		for len(c.boundChan) > 0 {
			<-c.boundChan
		}
	}
	// One that could not be queued can be tried again.
	r := &ReconcileConn{client: c, ended: make(chan struct{})}
	if err := r.SendHello(degraded); err != nil {
		t.Fatal(err)
	}
	for len(c.boundChan) < cap(c.boundChan) {
		c.boundChan <- boundFrame{}
	}
	if err := r.SendHello(healthy); !errors.Is(err, errReconcileBacklog) {
		t.Fatalf("with a full queue: %v", err)
	}
	<-c.boundChan
	if err := r.SendHello(healthy); err != nil {
		t.Fatalf("with room again: %v", err)
	}
}

// #15086: the limit is for a window, not for the life of a connection. Whatever a
// server sends that keeps to its own limit is taken, also if the network holds
// frames back for up to a window and delivers them at once.
func TestRequestLimitIsForAWindow(t *testing.T) {
	r := &ReconcileConn{}
	start := time.Now()
	for i := range 40 { // a server that uses its limit to the full
		sentAt := start.Add(time.Duration(i) * ReconcileRequestWindow)
		late := time.Duration((i+1)%2) * (ReconcileRequestWindow - time.Second) // every other batch comes with the next
		for n := range ReconcileRequestsPerWindow {
			if !r.takes(sentAt.Add(late)) {
				t.Fatalf("batch %d, request %d refused", i, n)
			}
		}
	}

	r = &ReconcileConn{}
	taken := 0
	for i := range 10_000 { // and one that does not keep to it, for 100 windows
		if r.takes(start.Add(time.Duration(i) * ReconcileRequestWindow / 100)) {
			taken++
		}
	}
	if limit := 100 * reconcileRequestsTaken; taken > limit || len(r.arrivals) > reconcileRequestsTaken {
		t.Fatalf("took %d requests in 100 windows, want at most %d; remembers %d", taken, limit, len(r.arrivals))
	}
}

// A frame of an exchange goes to its own connection or nowhere, also when it is
// queued already as the connection goes.
func TestReconcileFramesStayOnTheirConnection(t *testing.T) {
	c, peer, offers, _ := startReconcileClient(t)
	conn := <-peer.conns
	welcome(t, conn, CommandReconcileCapability)
	peer.next(t)
	old := <-offers
	if err := old.SendAnswer(ReconcileAnswer{RequestID: "here", Answers: []ReconcileAnswerItem{}}); err != nil {
		t.Fatal(err)
	}
	if frame := peer.next(t); frame["type"] != ReconcileAnswerType || frame["requestId"] != "here" {
		t.Fatalf("sent %v", frame)
	}

	c.ForceReconnect()
	conn = <-peer.conns
	<-old.Ended()
	if err := old.SendAnswer(ReconcileAnswer{}); !errors.Is(err, ErrReconcileConnOver) {
		t.Fatalf("an answer for a connection that is over: %v", err)
	}
	c.boundChan <- boundFrame{conn: old.conn, data: []byte(`{"type":"stale"}`)}
	peer.wantSilence(t, conn)
	awaitDrained := time.Now().Add(10 * time.Second)
	for len(c.boundChan) > 0 {
		if time.Now().After(awaitDrained) {
			t.Fatal("the stale frame is still queued")
		}
		time.Sleep(time.Millisecond)
	}
	peer.wantSilence(t, conn)
}
