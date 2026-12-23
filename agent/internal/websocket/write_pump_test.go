package websocket

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const (
	pumpTunnelA = "aaaaaaaa-0000-4000-8000-000000000001"
	pumpTunnelB = "bbbbbbbb-0000-4000-8000-000000000002"
	fastUplink  = 1 << 30
)

// arrivals notes what arrives at the server: "text:<text>", "data:<tunnel>:<data>",
// "close:<tunnel>:<reason>" and "picture".
type arrivals struct {
	mu  sync.Mutex
	got []string
}

func (w *arrivals) note(messageType int, data []byte) {
	entry := "text:" + string(data)
	var res CommandResult
	switch {
	case messageType == websocket.BinaryMessage && data[0] == tunnelDataFrame:
		entry = "data:" + tunnelOfFrame(data) + ":" + string(data[tunnelFrameHeader:])
	case messageType == websocket.BinaryMessage:
		entry = "picture"
	case json.Unmarshal(data, &res) == nil && strings.HasPrefix(res.CommandID, TunnelClosedPrefix):
		entry = "close:" + strings.TrimPrefix(res.CommandID, TunnelClosedPrefix) + ":" + res.Error
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.got = append(w.got, entry)
}

func (w *arrivals) all() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return slices.Clone(w.got)
}

// await returns what arrived once there are n messages.
func (w *arrivals) await(t *testing.T, n int) []string {
	t.Helper()
	eventually(t, fmt.Sprintf("%d messages at the server", n), func() bool { return len(w.all()) >= n })
	return w.all()
}

func startWriter(t *testing.T, c *Client) (stop func()) {
	t.Helper()
	done, exited := make(chan struct{}), make(chan struct{})
	go c.writePump(done, exited)
	return sync.OnceFunc(func() {
		close(done)
		<-exited
	})
}

func closeResult(tunnel, reason string) CommandResult {
	return CommandResult{Type: "command_result", CommandID: TunnelClosedPrefix + tunnel, Status: "completed", Error: reason}
}

func mustSend(t *testing.T, c *Client, tunnel, data string) {
	t.Helper()
	if err := c.SendTunnelData(tunnel, []byte(data), nil); err != nil {
		t.Fatal(err)
	}
}

// The piece takes longer than the read deadline. A ping that waited for it came
// too late, and the agent lost its connection.
func TestAPingDoesNotWaitForALargeMessage(t *testing.T) {
	c := newSlowClient(t, 128<<10, func(int, []byte) {})
	c.pongWait = 3 * time.Second
	c.binaryFrameChan <- append([]byte{tunnelDataFrame}, make([]byte, 512<<10)...)

	done, exited := make(chan struct{}), make(chan struct{})
	go c.writePump(done, exited)
	go c.pingPump(c.conn, done, exited)
	readEnded := make(chan error, 1)
	go func() { readEnded <- c.readPump() }()
	select {
	case err := <-readEnded:
		t.Fatalf("the connection ended while a large message went out: %v", err)
	case <-time.After(c.pongWait + 500*time.Millisecond):
	}
	close(done)
	<-exited
}

func TestARunningClientSendsPings(t *testing.T) {
	pings := make(chan struct{}, 100)
	srv := newTestServer(t, func(conn *websocket.Conn) {
		answer := conn.PingHandler()
		conn.SetPingHandler(func(data string) error {
			pings <- struct{}{}
			return answer(data)
		})
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	defer srv.Close()
	c := newTestClient(srv.URL, noopHandler)
	c.startWindow, c.pongWait = 0, 500*time.Millisecond
	go c.Start()
	defer c.Stop()
	for range 3 {
		select {
		case <-pings:
		case <-time.After(5 * time.Second):
			t.Fatal("no ping")
		}
	}
}

func TestALargePieceGetsMoreTime(t *testing.T) {
	c := newSlowClient(t, fastUplink, func(int, []byte) {})
	slow := c.conn.NetConn().(*slowConn)
	for _, tc := range []struct {
		data int
		want time.Duration
	}{{100, writeWait}, {64 << 10, 2 * writeWait}} {
		before := time.Now()
		if !c.writeBinary(c.conn, append([]byte{tunnelDataFrame}, make([]byte, 36+tc.data)...)) {
			t.Fatal("not written")
		}
		slow.mu.Lock()
		got := slow.deadline.Sub(before)
		slow.mu.Unlock()
		if got < tc.want || got > tc.want+writeWait/2 {
			t.Errorf("%d bytes had %v, want %v", tc.data, got, tc.want)
		}
	}
}

// Without its writer a connection is of no use; pings would keep it.
func TestPingsEndWithTheWritePump(t *testing.T) {
	c := newSlowClient(t, fastUplink, func(int, []byte) {})
	exited, ended := make(chan struct{}), make(chan struct{})
	go func() {
		c.pingPump(c.conn, make(chan struct{}), exited)
		close(ended)
	}()
	close(exited)
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("pings go on without a write pump")
	}
}

func TestTextGoesBeforeWaitingData(t *testing.T) {
	w := &arrivals{}
	c := newSlowClient(t, fastUplink, w.note)
	for i := range 20 {
		mustSend(t, c, pumpTunnelA, fmt.Sprint(i))
	}
	for range 5 {
		c.sendChan <- []byte("t")
	}
	if err := c.SendResult(CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	defer startWriter(t, c)()
	for i, entry := range w.await(t, 26) {
		if isText := strings.HasPrefix(entry, "text:"); isText != (i < 6) {
			t.Fatalf("message %d is %q; text goes first", i, entry)
		}
	}
}

func TestASteadyFlowOfTextDoesNotStopTheData(t *testing.T) {
	w := &arrivals{}
	c := newSlowClient(t, fastUplink, w.note)
	for i := range 5 {
		mustSend(t, c, pumpTunnelA, fmt.Sprint(i))
	}
	for range cap(c.sendChan) {
		c.sendChan <- []byte("t")
	}
	defer startWriter(t, c)()
	got := w.await(t, 5+cap(c.sendChan))
	for i := range 5 {
		at := slices.Index(got, "data:"+pumpTunnelA+":"+fmt.Sprint(i))
		if want := (i+1)*(maxTextRun+1) - 1; at != want {
			t.Errorf("piece %d is message %d, want %d", i, at, want)
		}
	}
}

func TestTheCloseOfATunnelComesAfterItsLastData(t *testing.T) {
	w := &arrivals{}
	c := newSlowClient(t, fastUplink, w.note)
	for i := range 10 {
		mustSend(t, c, pumpTunnelA, fmt.Sprint(i))
		mustSend(t, c, pumpTunnelB, fmt.Sprint(i))
	}
	if err := c.SendResult(closeResult(pumpTunnelA, "bye")); err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		mustSend(t, c, pumpTunnelB, fmt.Sprint(10+i))
	}
	defer startWriter(t, c)()
	got := w.await(t, 26)
	closed := slices.Index(got, "close:"+pumpTunnelA+":bye")
	last := slices.Index(got, "data:"+pumpTunnelA+":9")
	if last < 0 || closed != last+1 {
		t.Fatalf("the last data is message %d and the close %d, want it right after: %v", last, closed, got)
	}
	eventually(t, "no tunnel is counted any more", func() bool {
		c.streams.mu.Lock()
		defer c.streams.mu.Unlock()
		return len(c.streams.output) == 0
	})
}

func TestTheCloseOfATunnelWithoutWaitingDataGoesAtOnce(t *testing.T) {
	w := &arrivals{}
	c := newSlowClient(t, fastUplink, w.note)
	mustSend(t, c, pumpTunnelB, "x")
	if err := c.SendResult(closeResult(pumpTunnelA, "")); err != nil {
		t.Fatal(err)
	}
	if len(c.resultChan) != 1 {
		t.Fatal("the close waits for the data of another tunnel")
	}
}

// failedWrites collects the results handed back for the outbox.
func failedWrites(c *Client) func() []string {
	var mu sync.Mutex
	var got []string
	c.OnResultWriteFailed = func(r CommandResult) {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, r.CommandID+":"+r.Error)
	}
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(got)
	}
}

func TestAHeldCloseGoesToTheOutbox(t *testing.T) {
	want := TunnelClosedPrefix + pumpTunnelA + ":bye"

	t.Run("at Stop", func(t *testing.T) {
		c := New(&Config{}, noopHandler)
		kept := failedWrites(c)
		mustSend(t, c, pumpTunnelA, "x")
		if err := c.SendResult(closeResult(pumpTunnelA, "bye")); err != nil {
			t.Fatal(err)
		}
		c.Stop()
		if got := kept(); !slices.Equal(got, []string{want}) {
			t.Fatalf("kept %v", got)
		}
		c.tunnelPieceDone(pumpTunnelA) // a send that ends after Stop hands over nothing twice
		<-c.undelivered.Flushed()
		if got := kept(); len(got) != 1 {
			t.Fatalf("kept %v", got)
		}
	})

	t.Run("when the results do not go out", func(t *testing.T) {
		c := New(&Config{}, noopHandler)
		kept := failedWrites(c)
		mustSend(t, c, pumpTunnelA, "x")
		if err := c.SendResult(closeResult(pumpTunnelA, "bye")); err != nil {
			t.Fatal(err)
		}
		for range cap(c.resultChan) {
			c.resultChan <- outboundResult{}
		}
		c.tunnelPieceDone(pumpTunnelA)
		eventually(t, "the close is kept", func() bool { return slices.Equal(kept(), []string{want}) })
	})

	t.Run("of a piece that fails while the client stops", func(t *testing.T) {
		c := New(&Config{}, noopHandler)
		kept := failedWrites(c)
		c.Stop()
		c.endTunnel(pumpTunnelA, "gone")
		<-c.undelivered.Flushed()
		if got := kept(); len(got) != 1 || !strings.HasSuffix(got[0], ": gone") {
			t.Fatalf("kept %v", got)
		}
	})

	t.Run("without a connection", func(t *testing.T) {
		c := New(&Config{}, noopHandler)
		kept := failedWrites(c)
		mustSend(t, c, pumpTunnelA, "x")
		defer startWriter(t, c)()
		eventually(t, "the close is kept", func() bool {
			return slices.Equal(kept(), []string{TunnelClosedPrefix + pumpTunnelA +
				":tunnel data could not be delivered: the connection to the server was lost"})
		})
	})
}

// A stream with a gap is of no use, so nothing of the tunnel follows one.
func TestAPieceThatIsNotWrittenEndsItsTunnel(t *testing.T) {
	r := &laneRecorder{}
	first := newSlowClient(t, fastUplink, func(int, []byte) {})
	c := New(&Config{}, r.handle)
	c.conn = first.conn
	_ = c.conn.Close()
	mustSend(t, c, pumpTunnelA, "lost")
	mustSend(t, c, pumpTunnelA, "after the gap")
	mustSend(t, c, pumpTunnelB, "of another tunnel")

	exited := make(chan struct{})
	c.writePump(make(chan struct{}), exited) // returns: the write fails
	eventually(t, "the device's side is closed", func() bool { return r.count(cmdTunnelClose) == 1 })
	if err := c.SendTunnelData(pumpTunnelA, []byte("later"), nil); err != ErrTunnelClosed {
		t.Fatalf("data of an ended tunnel is taken: %v", err)
	}

	w := &arrivals{}
	c.conn = newSlowClient(t, fastUplink, w.note).conn // connected again
	defer startWriter(t, c)()
	got := w.await(t, 2)
	time.Sleep(50 * time.Millisecond)
	slices.Sort(got)
	want := []string{
		"close:" + pumpTunnelA + ":tunnel data could not be delivered: the connection to the server was lost",
		"data:" + pumpTunnelB + ":of another tunnel",
	}
	if !slices.Equal(got, want) || len(w.all()) != 2 {
		t.Fatalf("got %v, want %v", w.all(), want)
	}
}

// A send that gave up is not on its way any more, so the close does not wait for it.
func TestASendThatGaveUpDoesNotHoldTheClose(t *testing.T) {
	c := New(&Config{}, noopHandler)
	for range cap(c.binaryFrameChan) {
		c.binaryFrameChan <- []byte("filler")
	}
	closed, gaveUp := make(chan struct{}), make(chan error, 1)
	go func() { gaveUp <- c.SendTunnelData(pumpTunnelA, []byte("x"), closed) }()
	eventually(t, "the send waits", func() bool {
		c.streams.mu.Lock()
		defer c.streams.mu.Unlock()
		return c.streams.output[pumpTunnelA] != nil
	})
	if err := c.SendResult(closeResult(pumpTunnelA, "bye")); err != nil {
		t.Fatal(err)
	}
	if len(c.resultChan) != 0 {
		t.Fatal("the close overtakes data that still waits")
	}
	close(closed)
	if err := <-gaveUp; err != ErrTunnelClosed {
		t.Fatalf("error = %v", err)
	}
	if len(c.resultChan) != 1 {
		t.Fatal("the close still waits")
	}
}

func TestAPictureThatIsNotWrittenEndsNothing(t *testing.T) {
	r := &laneRecorder{}
	c := New(&Config{}, r.handle)
	if err := c.SendDesktopFrame(pumpTunnelA, []byte("jpeg")); err != nil {
		t.Fatal(err)
	}
	stop := startWriter(t, c)
	eventually(t, "the picture is taken", func() bool { return len(c.binaryFrameChan) == 0 })
	stop()
	if r.count(cmdTunnelClose) != 0 || len(c.resultChan) != 0 {
		t.Fatal("a picture ended a tunnel")
	}
}
