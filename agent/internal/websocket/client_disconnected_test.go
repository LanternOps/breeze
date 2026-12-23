package websocket

import (
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func waitClosed(t *testing.T, what string, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: nothing within 5s", what)
	}
}

// The loop itself takes the quick wait when a session is live, and the ordinary
// one when none is.
func TestReconnectLoopAsksForTheQuickReturn(t *testing.T) {
	for _, live := range []bool{true, false} {
		clk := installFakeWSClock(t)
		installWSRand(t, 0.5)
		s := newScriptedWSServer(t, nil)
		c, connected := newWindowTestClient(s.srv.URL)
		var asked atomic.Int32
		c.QuickReconnectWanted = func() bool { asked.Add(1); return live }
		startLoop(t, c)
		sc := s.next(t)
		waitConnected(t, connected)
		clk.Advance(31 * time.Second)
		dropTCP(sc)

		want := 15500 * time.Millisecond // the middle of 1 to 30 s
		if live {
			want = 1125 * time.Millisecond // the middle of 250 ms to 2 s
		}
		if got := clk.NextWait(t); got != want {
			t.Fatalf("live=%v: wait = %v, want %v", live, got, want)
		}
		if n := asked.Load(); n != 1 {
			t.Fatalf("live=%v: asked %d times for one wait", live, n)
		}
	}
}

func TestReconnectLoopKeepsTheDrainHintWithALiveSession(t *testing.T) {
	clk := installFakeWSClock(t)
	installWSRand(t, 0.5)
	s := newScriptedWSServer(t, nil)
	c, connected := newWindowTestClient(s.srv.URL)
	stored := make(chan struct{}, 1)
	c.testHooks.drainStored = stored
	c.QuickReconnectWanted = always
	startLoop(t, c)
	sc := s.next(t)
	waitConnected(t, connected)
	clk.Advance(31 * time.Second)
	if err := sc.WriteJSON(map[string]any{"type": "drain", "reconnectWithinMs": 60000}); err != nil {
		t.Fatal(err)
	}
	waitClosed(t, "drain hint", stored)
	closeWith(t, sc, websocket.CloseGoingAway)
	if got := clk.NextWait(t); got != 30*time.Second {
		t.Fatalf("wait = %v, want 30s", got)
	}
}

// Once for each connection that was up, however it ended; not for a failed
// dial, and not for Stop.
func TestOnDisconnectedFiresOncePerLoss(t *testing.T) {
	clk := installFakeWSClock(t)
	installWSRand(t, 0.5)
	s := newScriptedWSServer(t, func(attempt int, w http.ResponseWriter) bool {
		if attempt == 1 || attempt == 3 {
			w.WriteHeader(http.StatusInternalServerError)
			return true
		}
		return false
	})
	c, connected := newWindowTestClient(s.srv.URL)
	var lost atomic.Int32
	pumpsEnded := make(chan bool, 16)
	c.OnDisconnected = func(<-chan struct{}) {
		lost.Add(1)
		c.connMu.RLock()
		writer := c.writerExited
		c.connMu.RUnlock()
		select {
		case <-writer:
			pumpsEnded <- !c.IsConnected()
		default:
			pumpsEnded <- false
		}
	}
	done := startLoop(t, c)
	redial := func() { clk.Advance(clk.NextWait(t)) }
	check := func(when string, want int32) {
		t.Helper()
		if got := lost.Load(); got != want {
			t.Fatalf("%s: OnDisconnected ran %d times, want %d", when, got, want)
		}
	}

	redial() // dial 1 is refused
	check("after a failed dial", 0)
	sc := s.next(t)
	waitConnected(t, connected)
	dropTCP(sc)
	redial()
	check("after the first loss", 1)
	redial() // dial 3 is refused
	check("after another failed dial", 1)
	s.next(t)
	waitConnected(t, connected)
	c.ForceReconnect()
	redial()
	check("after the agent's own close", 2)
	s.next(t)
	waitConnected(t, connected)
	c.Stop()
	waitClosed(t, "the loop after Stop", done)
	check("after Stop", 2)
	for range 2 {
		if !<-pumpsEnded {
			t.Fatal("OnDisconnected ran before the pumps had ended")
		}
	}
}

func inputCommand(session, key string) map[string]any {
	return map[string]any{"id": session + key, "type": "desktop_input", "payload": map[string]any{
		"sessionId": session, "event": map[string]any{"type": "key_down", "key": key},
	}}
}

// inputDone closes only when the input that was being handled is through, and
// what waited behind it is dropped: its key-ups may be lost.
func TestOnDisconnectedReportsWhenTheInputIsThrough(t *testing.T) {
	clk := installFakeWSClock(t)
	s := newScriptedWSServer(t, nil)
	c, connected := newWindowTestClient(s.srv.URL)
	var mu sync.Mutex
	var handled []string
	entered, release := make(chan struct{}), make(chan struct{})
	c.cmdHandler = func(cmd Command) CommandResult {
		mu.Lock()
		handled = append(handled, cmd.ID)
		mu.Unlock()
		if cmd.ID == "s1a" {
			close(entered)
			<-release
		}
		return CommandResult{Status: "completed"}
	}
	inputDone := make(chan (<-chan struct{}), 4)
	c.OnDisconnected = func(done <-chan struct{}) { inputDone <- done }
	startLoop(t, c)
	sc := s.next(t)
	waitConnected(t, connected)
	for _, cmd := range []map[string]any{inputCommand("s1", "a"), inputCommand("s1", "b"), inputCommand("s2", "c")} {
		if err := sc.WriteJSON(cmd); err != nil {
			t.Fatal(err)
		}
	}
	waitClosed(t, "the first input", entered)
	waitFor := func(what string, cond func() bool) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); !cond(); time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%s: not within 5s", what)
			}
		}
	}
	waitFor("the other session's input", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.Contains(handled, "s2c")
	})
	dropTCP(sc)

	done := <-inputDone
	if n := c.streams.count(); n != 0 {
		t.Errorf("%d lanes left after the loss", n)
	}
	select {
	case <-done:
		t.Fatal("inputDone closed while an input was being handled")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	waitClosed(t, "inputDone", done)
	mu.Lock()
	got := slices.Clone(handled)
	mu.Unlock()
	if slices.Contains(got, "s1b") {
		t.Errorf("input that was still waiting was handled after the loss: %v", got)
	}

	// The next connection's input runs, and with nothing in hand inputDone is
	// closed when OnDisconnected is called.
	clk.Advance(clk.NextWait(t))
	sc = s.next(t)
	waitConnected(t, connected)
	if err := sc.WriteJSON(inputCommand("s1", "d")); err != nil {
		t.Fatal(err)
	}
	waitFor("the input of the next connection", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.Contains(handled, "s1d") && c.streams.count() == 0
	})
	dropTCP(sc)
	select {
	case <-<-inputDone:
	default:
		t.Fatal("inputDone is open although no input is being handled")
	}
}

// Tunnels have their own way to end; a lost connection does not touch them.
func TestALostConnectionLeavesTunnelLanes(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	c := newTestClient("http://127.0.0.1:0", func(Command) CommandResult {
		<-block
		return CommandResult{Status: "completed"}
	})
	c.dispatchCommand(Command{ID: "1", Type: "tunnel_data", Payload: map[string]any{"tunnelId": "t", "data": "x"}})
	select {
	case <-c.endDesktopInput():
	default:
		t.Error("a tunnel counts as desktop input")
	}
	if n := c.streams.count(); n != 1 {
		t.Errorf("%d lanes, want the tunnel's", n)
	}
}
