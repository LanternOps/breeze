package websocket

import (
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The owner of undelivered results stores them on a disk that can hang (#14621).

// blockedOwner registers an owner that is stuck in OnResultWriteFailed until
// release is called. got lists what it was handed, in order.
func blockedOwner(t *testing.T, c *Client) (entered <-chan struct{}, release func(), got func() []string) {
	t.Helper()
	var mu sync.Mutex
	var ids []string
	in, hold := make(chan struct{}, 1024), make(chan struct{})
	c.OnResultWriteFailed = func(r CommandResult) {
		in <- struct{}{}
		<-hold
		mu.Lock()
		defer mu.Unlock()
		ids = append(ids, r.CommandID+":"+r.Status)
	}
	release = sync.OnceFunc(func() { close(hold) })
	t.Cleanup(release)
	return in, release, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(ids)
	}
}

func closesWithin(ch <-chan struct{}, d time.Duration) bool {
	select {
	case <-ch:
		return true
	case <-time.After(d):
		return false
	}
}

// The reconnect loop waits for the write pump, so the pump must not wait for
// the owner.
func TestReconnectDoesNotWaitForTheOwnersDisk(t *testing.T) {
	connected := make(chan *websocket.Conn, 4)
	srv := newTestServer(t, func(conn *websocket.Conn) {
		connected <- conn
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	defer srv.Close()
	c := newTestClient(srv.URL, noopHandler)
	entered, release, got := blockedOwner(t, c)
	go c.Start()
	defer c.Stop()
	defer release()
	<-connected
	waitFor(t, "the client to hold the connection", c.IsConnected)

	// The socket goes while the write pump is busy. One write fails, unless the
	// pump was done or had not begun.
	failed := false
	for try := 0; !failed && try < 50; try++ {
		for range 100 {
			_ = c.SendResult(CommandResult{Type: "command_result", CommandID: "mon-1", Status: "completed", Stdout: strings.Repeat("x", 50_000)})
		}
		c.ForceReconnect()
		select {
		case <-connected:
		case <-time.After(10 * time.Second):
			t.Fatal("no new connection while the owner is stuck")
		}
		waitFor(t, "the client to hold the connection", c.IsConnected)
		failed = closesWithin(entered, 20*time.Millisecond)
	}
	if !failed {
		t.Fatal("setup: no write failed")
	}
	flushed := c.UndeliveredStored()
	if closesWithin(flushed, 50*time.Millisecond) {
		t.Fatal("reported as stored while the owner is stuck")
	}
	release()
	if !closesWithin(flushed, 5*time.Second) || len(got()) == 0 {
		t.Fatalf("the owner got %v", got())
	}
}

func TestWritePumpExitsWhileTheOwnerIsStuck(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler) // no connection: the write fails
	entered, _, _ := blockedOwner(t, c)
	done, exited := make(chan struct{}), make(chan struct{})
	go c.writePump(done, exited)
	c.resultChan <- outboundResult{result: CommandResult{CommandID: "cmd-1"}}
	if !closesWithin(entered, 5*time.Second) {
		t.Fatal("the owner never got the result")
	}
	close(done)
	if !closesWithin(exited, 5*time.Second) {
		t.Fatal("the pump waits for the owner")
	}
}

func TestStopWaitsForTheOwnerOnlySoLong(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler)
	_, release, got := blockedOwner(t, c)
	for _, id := range []string{"cmd-1", "cmd-2"} {
		if err := c.SendResult(CommandResult{Type: "command_result", CommandID: id, Status: "completed"}); err != nil {
			t.Fatal(err)
		}
	}
	stopped := make(chan struct{})
	go func() { c.Stop(); close(stopped) }()
	if closesWithin(stopped, stopPersistWait/2) {
		t.Fatal("Stop did not wait at all; the process would exit under the write")
	}
	if !closesWithin(stopped, stopPersistWait+5*time.Second) {
		t.Fatal("Stop waits for ever")
	}
	release()
	waitFor(t, "both results", func() bool { return slices.Equal(got(), []string{"cmd-1:completed", "cmd-2:completed"}) })
}

// An id can have two results. The one produced last must be stored last, also
// when the first is still waiting for the disk.
func TestUndeliveredResultsAreStoredInOrder(t *testing.T) {
	c := newTestClient("http://localhost", func(Command) CommandResult { return CommandResult{Status: "completed"} })
	_, release, got := blockedOwner(t, c)
	c.preserveUnattended(CommandResult{CommandID: "cmd-1", Status: "failed"})
	c.Stop() // the next result is refused, and goes to the owner directly

	handedOff := make(chan struct{})
	c.OnResultHandedOff = func(CommandResult) { close(handedOff) }
	go c.processCommand(Command{ID: "cmd-1", Type: "run_script"})
	if closesWithin(handedOff, 100*time.Millisecond) {
		t.Fatal("handed off before it was stored; the journal entry would be gone")
	}
	release()
	if !closesWithin(handedOff, 5*time.Second) {
		t.Fatal("never handed off")
	}
	if want := []string{"cmd-1:failed", "cmd-1:completed"}; !slices.Equal(got(), want) {
		t.Fatalf("stored %v, want %v", got(), want)
	}
}

// Terminal commands share one lane, and the read pump waits for room in it.
func TestOrderedLaneDoesNotWaitForTheOwner(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler)
	entered, _, _ := blockedOwner(t, c)
	for len(c.resultChan) < cap(c.resultChan) {
		c.resultChan <- outboundResult{}
	}
	returned := make(chan struct{})
	go func() { c.processCommand(Command{ID: "term-1", Type: "terminal_data"}); close(returned) }()
	if !closesWithin(returned, 5*time.Second) {
		t.Fatal("the lane waits for the owner")
	}
	if !closesWithin(entered, 5*time.Second) {
		t.Fatal("the owner never got the result")
	}

	for range 2 * maxUndelivered {
		c.preserveUnattended(CommandResult{CommandID: "term-2"})
	}
	if n := c.undelivered.Len(); n != maxUndelivered {
		t.Fatalf("%d results wait, want at most %d", n, maxUndelivered)
	}
}

// The write pump may have a result in its hands, neither written nor in the
// channel, when Stop drains the channel.
func TestStopWaitsForTheResultInTheWritePumpsHands(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler)
	_, release, got := blockedOwner(t, c)
	release()
	done, exited := make(chan struct{}), make(chan struct{})
	c.writerExited = exited
	c.resends.mu.Lock() // parks the pump right after it takes the result
	go c.writePump(done, exited)
	c.resultChan <- outboundResult{result: CommandResult{CommandID: "cmd-1", Status: "completed"}}
	waitFor(t, "the pump to take it", func() bool { return len(c.resultChan) == 0 })
	stopped := make(chan struct{})
	go func() { c.Stop(); close(stopped) }()
	if closesWithin(stopped, 100*time.Millisecond) {
		t.Error("Stop returned with a result neither written nor stored")
	}
	c.resends.mu.Unlock()
	if !closesWithin(stopped, 5*time.Second) || !slices.Equal(got(), []string{"cmd-1:completed"}) {
		t.Fatalf("the owner has %v", got())
	}
}

// The heartbeat asks once per connect whether everything is stored. While a
// disk hangs and the socket flaps, that must not use up the room for results.
func TestAskingWhetherAllIsStoredTakesNoRoom(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler)
	entered, release, got := blockedOwner(t, c)
	c.preserveUnattended(CommandResult{CommandID: "cmd-1", Status: "completed"})
	<-entered
	for range maxUndelivered {
		c.UndeliveredStored()
	}
	c.preserveUnattended(CommandResult{CommandID: "cmd-2", Status: "completed"})
	release()
	<-c.UndeliveredStored()
	if want := []string{"cmd-1:completed", "cmd-2:completed"}; !slices.Equal(got(), want) {
		t.Fatalf("stored %v, want %v", got(), want)
	}
}
