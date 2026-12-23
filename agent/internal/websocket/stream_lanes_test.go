package websocket

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	gorillaws "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/logging"
)

// #15000 / #15021: input events and tunnel bytes are ordered streams. Each
// session and tunnel has a lane of its own; a stuck one holds up nothing else,
// and a stop always gets past it.

const laneTestWait = 10 * time.Second

// laneRecorder is a command handler that notes what ran, and can be made to
// block or fail for chosen command ids.
type laneRecorder struct {
	mu      sync.Mutex
	ran     []Command
	block   map[string]chan struct{}
	results map[string]CommandResult
	delay   time.Duration
}

func (r *laneRecorder) handle(cmd Command) CommandResult {
	time.Sleep(r.delay)
	r.mu.Lock()
	r.ran = append(r.ran, cmd)
	gate, result := r.block[cmd.ID], r.results[cmd.ID]
	r.mu.Unlock()
	if gate != nil {
		<-gate
	}
	if result.Status == "" {
		result.Status = "completed"
	}
	return result
}

func (r *laneRecorder) ids(cmdType string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	ids := []string{}
	for _, cmd := range r.ran {
		if cmd.Type == cmdType {
			ids = append(ids, cmd.ID)
		}
	}
	return ids
}

func (r *laneRecorder) count(cmdType string) int { return len(r.ids(cmdType)) }

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(laneTestWait); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting until %s", what)
}

func newLaneClient(t *testing.T, r *laneRecorder) *Client {
	t.Helper()
	c := New(&Config{}, r.handle)
	t.Cleanup(c.Stop)
	return c
}

func inputCmd(session string, n int, eventType string) Command {
	return Command{ID: fmt.Sprintf("%s-%d", session, n), Type: "desktop_input", Payload: map[string]any{
		"sessionId": session, "event": map[string]any{"type": eventType, "key": fmt.Sprintf("k%d", n)},
	}}
}

func tunnelCmd(tunnel string, n int) Command {
	return Command{ID: fmt.Sprintf("%s-%d", tunnel, n), Type: "tunnel_data", Payload: map[string]any{
		"tunnelId": tunnel, "data": "eA==",
	}}
}

func closeCmd(tunnel string) Command {
	return Command{ID: "tun-close-" + tunnel, Type: "tunnel_close", Payload: map[string]any{"tunnelId": tunnel}}
}

// queuedResults empties resultChan (no write pump runs in these tests).
func queuedResults(c *Client) []CommandResult {
	var out []CommandResult
	for {
		select {
		case res := <-c.resultChan:
			out = append(out, res.result)
		default:
			return out
		}
	}
}

func TestStreamCommandsRunInOrderWithASlowHandler(t *testing.T) {
	const n = 300
	r := &laneRecorder{delay: 10 * time.Microsecond}
	c := newLaneClient(t, r)
	var wantInput, wantTunnel []string
	for i := range n {
		in, tun := inputCmd("sess", i, "key_press"), tunnelCmd("tun", i)
		wantInput, wantTunnel = append(wantInput, in.ID), append(wantTunnel, tun.ID)
		c.dispatchCommand(in)
		c.dispatchCommand(tun)
	}
	eventually(t, "every command ran", func() bool { return r.count("desktop_input")+r.count("tunnel_data") == 2*n })
	if got := r.ids("desktop_input"); !slices.Equal(got, wantInput) {
		t.Fatalf("input ran out of order: %v", got)
	}
	if got := r.ids("tunnel_data"); !slices.Equal(got, wantTunnel) {
		t.Fatalf("tunnel data ran out of order: %v", got)
	}
	eventually(t, "idle lanes are gone", func() bool { return c.streams.count() == 0 })
}

// The real path, readPump included.
func TestReadPumpDeliversInputInOrderWithoutAnswers(t *testing.T) {
	const n = 200
	r := &laneRecorder{delay: 10 * time.Microsecond}
	frames := make(chan map[string]any, 2*n)
	srv := newTestServer(t, func(conn *gorillaws.Conn) {
		for i := range n {
			_ = conn.WriteJSON(inputCmd("sess", i, "key_press"))
			_ = conn.WriteJSON(tunnelCmd("tun", i))
		}
		for {
			var frame map[string]any
			if conn.ReadJSON(&frame) != nil {
				return
			}
			frames <- frame
		}
	})
	defer srv.Close()
	c := newTestClient(srv.URL, r.handle)
	go c.Start()
	defer c.Stop()

	eventually(t, "every command ran", func() bool { return r.count("desktop_input")+r.count("tunnel_data") == 2*n })
	for i, id := range r.ids("desktop_input") {
		if want := fmt.Sprintf("sess-%d", i); id != want {
			t.Fatalf("input %d is %s, want %s", i, id, want)
		}
	}
	// A result that is answered marks the end of what could have been sent before.
	if err := c.SendResult(CommandResult{Type: "command_result", CommandID: "marker", Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	select {
	case frame := <-frames:
		if frame["commandId"] != "marker" {
			t.Fatalf("the agent answered a stream command: %v", frame)
		}
	case <-time.After(laneTestWait):
		t.Fatal("the marker result never arrived")
	}
}

func TestBlockedLaneHoldsNothingElse(t *testing.T) {
	gate := make(chan struct{})
	defer close(gate)
	r := &laneRecorder{block: map[string]chan struct{}{"stuck-0": gate, "stuckdesk-0": gate}}
	c := newLaneClient(t, r)
	c.dispatchCommand(tunnelCmd("stuck", 0))
	c.dispatchCommand(inputCmd("stuckdesk", 0, "key_down"))
	eventually(t, "both lanes are stuck", func() bool { return r.count("tunnel_data") == 1 && r.count("desktop_input") == 1 })

	returned := make(chan struct{})
	go func() { // stands in for the read pump: it must not wait for a lane
		defer close(returned)
		for i := 1; i < 100; i++ {
			c.dispatchCommand(tunnelCmd("stuck", i))
			c.dispatchCommand(inputCmd("stuckdesk", i, "key_down"))
		}
		c.dispatchCommand(tunnelCmd("other", 0))
		c.dispatchCommand(inputCmd("otherdesk", 0, "key_down"))
		c.dispatchCommand(Command{ID: "term", Type: "terminal_data"})
	}()
	select {
	case <-returned:
	case <-time.After(laneTestWait):
		t.Fatal("a stuck lane held the read pump")
	}
	eventually(t, "the others ran", func() bool {
		return slices.Contains(r.ids("tunnel_data"), "other-0") &&
			slices.Contains(r.ids("desktop_input"), "otherdesk-0") && r.count("terminal_data") == 1
	})
}

func TestStopsPassAStuckLane(t *testing.T) {
	for _, stop := range []string{"tunnel_close", "desktop_stream_stop", "stop_desktop"} {
		t.Run(stop, func(t *testing.T) {
			gate := make(chan struct{})
			r := &laneRecorder{block: map[string]chan struct{}{"x-0": gate}}
			c := newLaneClient(t, r)
			stream, streamType, cmd := tunnelCmd, "tunnel_data", closeCmd("x")
			if stop != "tunnel_close" {
				stream = func(id string, n int) Command { return inputCmd(id, n, "key_down") }
				streamType = "desktop_input"
				cmd = Command{ID: "stop", Type: stop, Payload: map[string]any{"sessionId": "x"}}
			}
			for i := range 5 {
				c.dispatchCommand(stream("x", i))
			}
			eventually(t, "the lane is stuck", func() bool { return r.count(streamType) == 1 })
			c.dispatchCommand(cmd)
			eventually(t, "the stop ran", func() bool { return r.count(stop) == 1 })
			close(gate)
			eventually(t, "the stop is answered", func() bool {
				return slices.ContainsFunc(queuedResults(c), func(res CommandResult) bool { return res.CommandID == cmd.ID })
			})
			time.Sleep(20 * time.Millisecond)
			if got := r.ids(streamType); len(got) != 1 {
				t.Fatalf("ran after the stop: %v", got)
			}
		})
	}
}

// Bytes that arrived before a close still go out when the lane is healthy.
func TestTunnelCloseLetsAHealthyLaneFinish(t *testing.T) {
	// The lane decides here, not the clock of a busy machine.
	grace := tunnelCloseGrace
	tunnelCloseGrace = time.Hour
	t.Cleanup(func() { tunnelCloseGrace = grace })
	r := &laneRecorder{delay: 100 * time.Microsecond}
	c := newLaneClient(t, r)
	for i := range 100 {
		c.dispatchCommand(tunnelCmd("x", i))
	}
	c.dispatchCommand(closeCmd("x"))
	c.dispatchCommand(tunnelCmd("x", 100)) // after the close: not delivered
	eventually(t, "the close ran", func() bool { return r.count("tunnel_close") == 1 })
	if got := r.count("tunnel_data"); got != 100 {
		t.Fatalf("%d pieces delivered before the close, want 100", got)
	}
}

func TestUndeliveredTunnelDataEndsTheTunnel(t *testing.T) {
	r := &laneRecorder{
		delay:   100 * time.Microsecond,
		results: map[string]CommandResult{"x-2": {Status: "failed", Error: "broken pipe"}},
	}
	c := newLaneClient(t, r)
	for i := range 50 {
		c.dispatchCommand(tunnelCmd("x", i))
	}
	c.dispatchCommand(tunnelCmd("other", 0))
	eventually(t, "the tunnel is closed", func() bool { return r.count("tunnel_close") == 1 })
	c.dispatchCommand(tunnelCmd("x", 99))
	eventually(t, "the other tunnel goes on", func() bool { return slices.Contains(r.ids("tunnel_data"), "other-0") })
	time.Sleep(20 * time.Millisecond)
	for _, id := range r.ids("tunnel_data") {
		if id != "x-0" && id != "x-1" && id != "x-2" && id != "other-0" {
			t.Fatalf("%s was delivered after the gap", id)
		}
	}
	var told []CommandResult
	for _, res := range queuedResults(c) {
		if res.CommandID == "tun-closed-x" {
			told = append(told, res)
		}
	}
	if len(told) != 1 || !strings.Contains(told[0].Error, "broken pipe") {
		t.Fatalf("the server should be told once, with the reason: %+v", told)
	}
}

func TestPanicWhileDeliveringEndsTheTunnel(t *testing.T) {
	r := &laneRecorder{}
	c := New(&Config{}, func(cmd Command) CommandResult {
		if cmd.ID == "x-0" {
			panic("handler exploded")
		}
		return r.handle(cmd)
	})
	defer c.Stop()
	c.dispatchCommand(tunnelCmd("x", 0))
	eventually(t, "the tunnel is closed", func() bool { return r.count("tunnel_close") == 1 })
}

// An older API names two pieces of one millisecond alike. The second one is
// lost there as before; the tunnel must not get worse than that.
func TestDuplicateTunnelDataDoesNotEndTheTunnel(t *testing.T) {
	r := &laneRecorder{results: map[string]CommandResult{"x-1": {Status: "duplicate"}}}
	c := newLaneClient(t, r)
	for i := range 3 {
		c.dispatchCommand(tunnelCmd("x", i))
	}
	eventually(t, "the third piece ran", func() bool { return r.count("tunnel_data") == 3 })
	if got := r.count("tunnel_close"); got != 0 {
		t.Fatal("a duplicate id ended the tunnel")
	}
}

func TestFullTunnelLaneEndsTheTunnel(t *testing.T) {
	gate := make(chan struct{})
	defer close(gate)
	r := &laneRecorder{block: map[string]chan struct{}{"x-0": gate}}
	c := newLaneClient(t, r)
	for i := range maxTunnelQueued + 10 {
		c.dispatchCommand(tunnelCmd("x", i))
	}
	eventually(t, "the tunnel is closed", func() bool { return r.count("tunnel_close") == 1 })

	big := tunnelCmd("y", 0)
	big.Payload["data"] = strings.Repeat("A", maxTunnelQueuedBytes/4)
	r.mu.Lock()
	r.block["y-0"] = gate
	r.mu.Unlock()
	for range 7 {
		c.dispatchCommand(big)
	}
	eventually(t, "the tunnel over its byte bound is closed", func() bool { return r.count("tunnel_close") == 2 })
}

// The byte bound is about what waits, not about what a tunnel ever carried.
func TestDeliveredTunnelDataLeavesTheByteBound(t *testing.T) {
	r := &laneRecorder{}
	c := newLaneClient(t, r)
	big := strings.Repeat("A", maxTunnelQueuedBytes/4)
	for i := range 12 {
		cmd := tunnelCmd("x", i)
		cmd.Payload["data"] = big
		c.dispatchCommand(cmd)
		// Keep a small piece behind it, so that the lane lives on.
		c.dispatchCommand(tunnelCmd("x", 100+i))
		eventually(t, "the large piece ran", func() bool { return slices.Contains(r.ids("tunnel_data"), cmd.ID) })
	}
	if got := r.count("tunnel_close"); got != 0 {
		t.Fatal("a tunnel that keeps up was ended")
	}
}

func TestEmptyTunnelDataIsNoGap(t *testing.T) {
	r := &laneRecorder{}
	c := newLaneClient(t, r)
	empty := tunnelCmd("x", 0)
	empty.Payload["data"] = ""
	c.dispatchCommand(empty)
	c.dispatchCommand(tunnelCmd("x", 1))
	eventually(t, "the next piece ran", func() bool { return r.count("tunnel_data") > 0 })
	if got := r.ids("tunnel_data"); !slices.Equal(got, []string{"x-1"}) {
		t.Fatalf("ran %v, want only x-1", got)
	}
}

// A tunnel closed while it was still being opened must not stay open.
func TestTunnelClosedWhileOpeningIsClosedAgainAfterwards(t *testing.T) {
	gate := make(chan struct{})
	r := &laneRecorder{block: map[string]chan struct{}{"tun-open-x": gate}}
	c := newLaneClient(t, r)
	c.dispatchCommand(Command{ID: "tun-open-x", Type: "tunnel_open", Payload: map[string]any{"tunnelId": "x"}})
	eventually(t, "the open runs", func() bool { return r.count("tunnel_open") == 1 })
	c.dispatchCommand(closeCmd("x"))
	eventually(t, "the close passed it", func() bool { return r.count("tunnel_close") == 1 })
	close(gate)
	eventually(t, "it is closed again", func() bool { return r.count("tunnel_close") == 2 })
}

func TestFullDesktopLaneKeepsReleasesAndMergesMoves(t *testing.T) {
	gate := make(chan struct{})
	r := &laneRecorder{block: map[string]chan struct{}{"x-0": gate}}
	c := newLaneClient(t, r)
	c.dispatchCommand(inputCmd("x", 0, "key_down"))
	eventually(t, "the lane is stuck", func() bool { return r.count("desktop_input") == 1 })
	for i := 1; i <= 100; i++ {
		c.dispatchCommand(inputCmd("x", i, "mouse_move"))
	}
	for i := 101; i < 101+maxDesktopQueued; i++ { // one more than fits behind the move
		c.dispatchCommand(inputCmd("x", i, "key_down"))
	}
	c.dispatchCommand(inputCmd("x", 9999, "key_up"))
	close(gate)
	eventually(t, "the lane is empty", func() bool { return c.streams.count() == 0 })
	got := r.ids("desktop_input")
	if got[1] != "x-100" || got[2] != "x-101" {
		t.Fatalf("waiting moves were not merged into the newest: %v", got[:4])
	}
	if len(got) != 1+maxDesktopQueued+1 || got[len(got)-1] != "x-9999" {
		t.Fatalf("ran %d events, last %s; want %d, last the release", len(got), got[len(got)-1], maxDesktopQueued+2)
	}
}

// laneClock is a clock that a test moves by hand.
type laneClock struct {
	mu  sync.Mutex
	now time.Time
}

func (l *laneClock) Now() time.Time {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.now
}

func (l *laneClock) advance(d time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.now = l.now.Add(d)
}

func TestInputThatWaitedBehindAStuckHandlerIsSkipped(t *testing.T) {
	gate := make(chan struct{})
	r := &laneRecorder{block: map[string]chan struct{}{"x-0": gate}}
	c := newLaneClient(t, r)
	clock := &laneClock{now: time.Unix(1000, 0)}
	c.streams.clock = clock.Now
	c.dispatchCommand(inputCmd("x", 0, "key_down"))
	eventually(t, "the lane is stuck", func() bool { return r.count("desktop_input") == 1 })
	for i, eventType := range []string{"key_up", "mouse_down", "mouse_up", "key_down", "key_press", "mouse_scroll", "mouse_move"} {
		c.dispatchCommand(inputCmd("x", i+1, eventType))
	}
	clock.advance(maxDesktopInputAge)
	c.dispatchCommand(inputCmd("x", 20, "mouse_down"))
	c.dispatchCommand(inputCmd("x", 21, "key_press"))
	clock.advance(time.Millisecond)
	close(gate)
	eventually(t, "the lane is empty", func() bool { return c.streams.count() == 0 })
	if got, want := r.ids("desktop_input"), []string{"x-0", "x-1", "x-3", "x-20", "x-21"}; !slices.Equal(got, want) {
		t.Fatalf("ran %v, want %v: the releases and what is fresh", got, want)
	}
}

// What is too late is decided once, when the stuck handler returns. Decided key
// by key it would skip every second one of a run.
func TestNoGapsInTheKeysAfterAStuckHandler(t *testing.T) {
	clock := &laneClock{now: time.Unix(1000, 0)}
	r := &laneRecorder{}
	started, gate := make(chan struct{}), make(chan struct{})
	c := New(&Config{}, func(cmd Command) CommandResult {
		if cmd.ID == "x-0" {
			close(started)
			<-gate
		}
		clock.advance(30 * time.Millisecond)
		return r.handle(cmd)
	})
	defer c.Stop()
	c.streams.clock = clock.Now
	c.dispatchCommand(inputCmd("x", 0, "key_press"))
	<-started
	for i := 1; i <= 180; i++ {
		clock.advance(time.Second / 60)
		c.dispatchCommand(inputCmd("x", i, "key_press"))
	}
	close(gate)
	eventually(t, "the lane is empty", func() bool { return c.streams.count() == 0 })
	got := r.ids("desktop_input")[1:]
	if len(got) < 100 || len(got) > 125 {
		t.Fatalf("%d keys ran, want those of the last two seconds", len(got))
	}
	for i, id := range got {
		if want := "x-" + strconv.Itoa(180-len(got)+1+i); id != want {
			t.Fatalf("key %d is %s, want %s: a gap", i, id, want)
		}
	}
}

// Without a stuck handler a long line is a paste on a slow device. Its keys
// stay; a click behind it is still too late.
func TestKeysBehindASlowHandlerAreKeptButNoLateClick(t *testing.T) {
	clock := &laneClock{now: time.Unix(1000, 0)}
	r := &laneRecorder{}
	gate := make(chan struct{})
	c := New(&Config{}, func(cmd Command) CommandResult {
		<-gate
		clock.advance(100 * time.Millisecond)
		return r.handle(cmd)
	})
	defer c.Stop()
	c.streams.clock = clock.Now
	for i := range 50 {
		c.dispatchCommand(inputCmd("x", i, "key_press"))
	}
	c.dispatchCommand(inputCmd("x", 50, "mouse_down"))
	c.dispatchCommand(inputCmd("x", 51, "mouse_up"))
	close(gate)
	eventually(t, "the lane is empty", func() bool { return c.streams.count() == 0 })
	got := r.ids("desktop_input")
	if len(got) != 51 || slices.Contains(got, "x-50") || got[50] != "x-51" {
		t.Fatalf("ran %d events, last %s; want the 50 keys and the release", len(got), got[len(got)-1])
	}
}

func TestStreamFailureLogIsLimitedAndNamesNoKey(t *testing.T) {
	var n streamFailureLog
	now := time.Now()
	if report, _ := n.note("desktop_input", now); !report {
		t.Fatal("the first failure must be logged")
	}
	for range 500 {
		if report, _ := n.note("desktop_input", now.Add(time.Second)); report {
			t.Fatal("a burst of failures must not flood the log")
		}
	}
	if report, unreported := n.note("desktop_input", now.Add(streamFailureLogEvery)); !report || unreported != 500 {
		t.Fatalf("report=%v unreported=%d, want the 500 held back to be counted", report, unreported)
	}
	for _, text := range []string{
		"unknown key: s", `x11: unknown key "s"`, "keysym 0x73 not mappable on current layout",
		"SendInput failed for key_down vk=0x53 scan=0x1F",
	} {
		if got := withoutKeyName(text); got != "a key event could not be delivered" {
			t.Fatalf("%q still names the key: %q", text, got)
		}
	}
	if got := withoutKeyName("no input handler available"); got != "no input handler available" {
		t.Fatalf("an ordinary error was changed: %q", got)
	}
}

// One tunnel_data command is one piece of a byte stream, and there can be
// thousands a second. Other commands keep their line each.
func TestTunnelPiecesDoNotFillTheLog(t *testing.T) {
	buf := &lockedBuffer{}
	logging.Init("text", "debug", buf)
	t.Cleanup(func() { logging.Init("text", "info", nil) })
	const n = 500
	r := &laneRecorder{}
	c := newLaneClient(t, r)
	for i := 0; i < n; i++ {
		c.dispatchStreamCommand(tunnelCmd("t1", i))
		c.dispatchStreamCommand(tunnelCmd("t2", i))
		c.dispatchStreamCommand(inputCmd("d1", i, "key_press"))
	}
	eventually(t, "all ran", func() bool { return r.count("tunnel_data") == 2*n && r.count("desktop_input") == n })
	lines := map[string]int{}
	for _, line := range strings.Split(buf.String(), "\n") {
		for _, cmdType := range []string{"tunnel_data", "desktop_input"} {
			if strings.Contains(line, "dispatching command") && strings.Contains(line, "commandType="+cmdType) {
				lines[cmdType]++
			}
		}
	}
	if lines["tunnel_data"] != 2 || lines["desktop_input"] != n {
		t.Fatalf("lines = %v, want one per tunnel and one per input event", lines)
	}
}

// Data that keeps coming for a tunnel that has ended.
func TestDataForADeadTunnelDoesNotFillTheLog(t *testing.T) {
	buf := &lockedBuffer{}
	logging.Init("text", "debug", buf)
	t.Cleanup(func() { logging.Init("text", "info", nil) })
	r := &laneRecorder{}
	c := newLaneClient(t, r)
	c.dispatchStreamCommand(closeCmd("t1"))
	eventually(t, "the close ran", func() bool { return r.count("tunnel_close") == 1 })
	before := strings.Count(buf.String(), "\n")
	for i := 0; i < 5000; i++ {
		c.dispatchStreamCommand(tunnelCmd("t1", i))
	}
	if lines := strings.Count(buf.String(), "\n") - before; lines != 1 {
		t.Fatalf("%d lines for 5,000 pieces, want 1", lines)
	}
}
