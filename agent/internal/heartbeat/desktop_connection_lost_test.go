package heartbeat

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// heldKeyRecorder stands in for the platform's input handler.
type heldKeyRecorder struct {
	desktop.InputHandler
	input   *desktop.SafeInput
	mu      sync.Mutex
	calls   []string
	onEvent func() // before the event is recorded; set before the first one
}

func (r *heldKeyRecorder) HandleEvent(ev desktop.InputEvent) error {
	if r.onEvent != nil {
		r.onEvent()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, ev.Type+":"+ev.Key)
	return nil
}

func (r *heldKeyRecorder) snapshot() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.calls)
}

// startHeldKeyStream starts a real stream whose input goes to a recorder.
func startHeldKeyStream(t *testing.T, mgr *desktop.WsSessionManager, id string) *heldKeyRecorder {
	t.Helper()
	rec := &heldKeyRecorder{}
	_, _, stream, err := mgr.StartSession(id, 0, desktop.DefaultStreamConfig(), testStreamLease(time.Hour),
		func(string, []byte) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	rec.input = desktop.NewSafeInput(rec, id)
	setUnexportedField(t, stream, "inputHandler", desktop.InputHandler(rec.input))
	t.Cleanup(func() { mgr.StopSession(id) })
	return rec
}

func waitForCalls(t *testing.T, rec *heldKeyRecorder, within time.Duration, want ...string) {
	t.Helper()
	for deadline := time.Now().Add(within); ; time.Sleep(time.Millisecond) {
		got := rec.snapshot()
		if slices.Equal(got, want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("after %v: injected %q, want %q", within, got, want)
		}
	}
}

func desktopInputPayload(event map[string]any) map[string]any {
	return map[string]any{"sessionId": streamSessionID, "event": event}
}

// A key-down that is on its way to the input handler when the connection goes
// must not stay down, whichever of the two comes first.
func TestConnectionLostRacesAKeyDownThatIsBeingHandled(t *testing.T) {
	h := &Heartbeat{wsDesktopMgr: newTestStreamManager()}
	rec := startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	for turn := range 300 {
		key := fmt.Sprintf("k%d", turn)
		inputDone := make(chan struct{})
		go func() {
			defer close(inputDone)
			handleDesktopInput(h, Command{
				Type: tools.CmdDesktopInput, Payload: desktopInputPayload(map[string]any{"type": "key_down", "key": key}),
			})
		}()
		h.onCommandConnectionLost(map[string]<-chan struct{}{streamSessionID: inputDone})
		<-inputDone
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Microsecond) {
			calls := rec.snapshot()
			if !slices.Contains(calls, "key_down:"+key) || calls[len(calls)-1] == "key_up:"+key {
				break // never pressed, or released
			}
			if time.Now().After(deadline) {
				t.Fatalf("turn %d: %q stays down", turn, key)
			}
		}
	}
}

// The first release does not wait for a handler that hangs.
func TestConnectionLostReleasesBeforeTheInputIsThrough(t *testing.T) {
	h := &Heartbeat{wsDesktopMgr: newTestStreamManager()}
	rec := startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	press := func(key string) {
		handleDesktopInput(h, Command{
			Type: tools.CmdDesktopInput, Payload: desktopInputPayload(map[string]any{"type": "key_down", "key": key}),
		})
	}
	press("shift")
	inputDone := make(chan struct{})
	h.onCommandConnectionLost(map[string]<-chan struct{}{streamSessionID: inputDone})
	waitForCalls(t, rec, 5*time.Second, "key_down:shift", "key_up:shift")
	press("ctrl") // the input that was still under way
	close(inputDone)
	waitForCalls(t, rec, 5*time.Second, "key_down:shift", "key_up:shift", "key_down:ctrl", "key_up:ctrl")
}

// The second release is for the session whose input was under way. What another
// session holds by then came over the next connection, and stays down.
func TestConnectionLostLeavesTheNewHoldsOfOtherSessions(t *testing.T) {
	h := &Heartbeat{wsDesktopMgr: newTestStreamManager()}
	const otherID = "other-stream"
	slow := startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	other := startHeldKeyStream(t, h.wsDesktopMgr, otherID)
	press := func(id, key string) {
		t.Helper()
		if err := h.wsDesktopMgr.HandleInput(id, desktop.InputEvent{Type: "key_down", Key: key}); err != nil {
			t.Fatal(err)
		}
	}
	press(streamSessionID, "shift")
	press(otherID, "shift")
	through := make(chan struct{})
	h.onCommandConnectionLost(map[string]<-chan struct{}{streamSessionID: through})
	waitForCalls(t, slow, 5*time.Second, "key_down:shift", "key_up:shift")
	waitForCalls(t, other, 5*time.Second, "key_down:shift", "key_up:shift")

	press(otherID, "alt") // over the next connection
	press(streamSessionID, "ctrl")
	close(through)
	waitForCalls(t, slow, 5*time.Second, "key_down:shift", "key_up:shift", "key_down:ctrl", "key_up:ctrl")
	time.Sleep(20 * time.Millisecond)
	waitForCalls(t, other, 0, "key_down:shift", "key_up:shift", "key_down:alt")
}

// The second release of a session does not wait for another session that hangs.
// Later than that, it would let go of a key pressed again after the reconnect.
func TestSecondReleaseDoesNotWaitForAnotherSession(t *testing.T) {
	h := &Heartbeat{wsDesktopMgr: newTestStreamManager()}
	const hungID = "hung-stream"
	rec := startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	hung := startHeldKeyStream(t, h.wsDesktopMgr, hungID)
	press := func(id, key string) {
		_ = h.wsDesktopMgr.HandleInput(id, desktop.InputEvent{Type: "key_down", Key: key})
	}
	press(streamSessionID, "shift")
	setUnexportedField(t, hung.input, "closeTimeout", time.Minute) // not given up during the test
	entered, unblock := make(chan struct{}, 4), make(chan struct{})
	hung.onEvent = func() { entered <- struct{}{}; <-unblock }
	hungThrough, through := make(chan struct{}), make(chan struct{})
	go func() { defer close(hungThrough); press(hungID, "alt") }()
	<-entered

	h.onCommandConnectionLost(map[string]<-chan struct{}{streamSessionID: through, hungID: hungThrough})
	waitForCalls(t, rec, 5*time.Second, "key_down:shift", "key_up:shift")
	press(streamSessionID, "ctrl") // the input that was under way
	close(through)
	for deadline := time.Now().Add(5 * time.Second); len(rec.snapshot()) < 4; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Error("the second release waits for the hung session")
			break
		}
	}

	press(streamSessionID, "shift") // over the next connection
	close(unblock)
	waitForCalls(t, hung, 5*time.Second, "key_down:alt", "key_up:alt")
	time.Sleep(50 * time.Millisecond)
	if calls := rec.snapshot(); calls[len(calls)-1] != "key_down:shift" {
		t.Fatalf("injected %q: Shift does not stay down", calls)
	}
}

// The whole way with a real server and the real client: Shift goes down, the
// server drops the connection, Shift comes up at once; the agent is back in
// under 3 s, and the session takes input again.
func TestDroppedConnectionReleasesKeysAndComesBackQuickly(t *testing.T) {
	conns := make(chan *gwebsocket.Conn, 4)
	var dials atomic.Int32
	redialed := make(chan time.Time, 1)
	released := make(chan struct{}) // the second dial gets its answer after this
	upgrader := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if dials.Add(1) == 2 {
			redialed <- time.Now()
			<-released
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conns <- conn
	}))
	defer srv.Close()
	accept := func(within time.Duration) *gwebsocket.Conn {
		t.Helper()
		select {
		case conn := <-conns:
			t.Cleanup(func() { _ = conn.Close() })
			go func() { // answers pings and notices the end
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						return
					}
				}
			}()
			return conn
		case <-time.After(within):
			t.Fatalf("the agent did not connect within %v", within)
			return nil
		}
	}

	root := t.TempDir()
	h := &Heartbeat{
		wsDesktopMgr:   newTestStreamManager(),
		seenCommands:   make(map[string]time.Time),
		resultOutbox:   newResultOutbox(root),
		commandJournal: newCommandJournal(commandJournalDir(root)),
	}
	h.accepting.Store(true)
	rec := startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	ws := websocket.New(&websocket.Config{
		ServerURL: srv.URL, AgentID: "a", AuthToken: secmem.NewSecureString("tok"), StartDialWindow: noStartDialJitter(),
	}, h.HandleCommand)
	h.SetWebSocketClient(ws)
	stopped := make(chan struct{})
	go func() { defer close(stopped); ws.Start() }()
	defer func() { ws.Stop(); <-stopped }()

	send := func(conn *gwebsocket.Conn, id string, event map[string]any) {
		t.Helper()
		err := conn.WriteJSON(map[string]any{"id": id, "type": tools.CmdDesktopInput, "payload": desktopInputPayload(event)})
		if err != nil {
			t.Fatal(err)
		}
	}

	conn := accept(5 * time.Second)
	send(conn, "in-1", map[string]any{"type": "key_down", "key": "shift"})
	waitForCalls(t, rec, 5*time.Second, "key_down:shift")
	_ = conn.UnderlyingConn().Close()
	lost := time.Now()
	func() { // the release does not need the next connection
		defer close(released)
		waitForCalls(t, rec, 3*time.Second, "key_down:shift", "key_up:shift")
	}()

	conn = accept(5 * time.Second)
	if took := (<-redialed).Sub(lost); took > 3*time.Second {
		t.Errorf("the agent came back after %v, want under 3s", took)
	}
	if !h.wsDesktopMgr.HasSession(streamSessionID) {
		t.Fatal("the session ended with the connection")
	}
	send(conn, "in-2", map[string]any{"type": "key_up", "key": "shift"})
	send(conn, "in-3", map[string]any{"type": "key_press", "key": "a"})
	waitForCalls(t, rec, 5*time.Second, "key_down:shift", "key_up:shift", "key_up:shift", "key_press:a")
}

// The client asks the stream manager, and only WebSocket streams count.
func TestSetWebSocketClientAsksForLiveStreams(t *testing.T) {
	h := &Heartbeat{desktopMgr: desktop.NewSessionManager(), wsDesktopMgr: newTestStreamManager()}
	h.commandJournal = newCommandJournal(commandJournalDir(t.TempDir()))
	ws := websocket.New(&websocket.Config{ServerURL: "http://localhost", AgentID: "a", AuthToken: secmem.NewSecureString("t")},
		h.HandleCommand)
	h.SetWebSocketClient(ws)
	setUnexportedField(t, h.desktopMgr, "sessions", map[string]*desktop.Session{"webrtc": {}})
	if ws.QuickReconnectWanted() {
		t.Error("wanted without a WebSocket stream")
	}
	startHeldKeyStream(t, h.wsDesktopMgr, streamSessionID)
	if !ws.QuickReconnectWanted() {
		t.Error("not wanted with a WebSocket stream")
	}
	h.wsDesktopMgr.StopSession(streamSessionID)
	if ws.QuickReconnectWanted() {
		t.Error("still wanted after the stream ended")
	}
}
