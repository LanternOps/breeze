package websocket

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// What the server allows a connection (agentWsMessageBudget.ts).
const (
	serverBurst     = 300
	serverPerSecond = 60
)

// Five busy terminals beside the fastest desktop stream, on a clock of the test.
func TestBusyTerminalsStayWithinTheBudgetOfTheServer(t *testing.T) {
	lane, never := newTerminalLane(), make(chan struct{})
	now := time.Now()
	tokens, sent := float64(serverBurst), 0
	spend := func() {
		if tokens--; tokens < 0 {
			t.Fatalf("the server drops a message after %d terminal messages", sent)
		}
	}
	for ms := range 60_000 {
		now = now.Add(time.Millisecond)
		tokens = min(serverBurst, tokens+serverPerSecond/1000.0)
		if ms%33 == 0 {
			spend() // a desktop picture
		}
		for i := range 5 {
			lane.add(fmt.Sprint("t", i), []byte("one line\r\n"), never)
		}
		for {
			_, data, _ := lane.take(now)
			if data == nil {
				break
			}
			sent++
			spend()
		}
	}
	if sent < 1000 {
		t.Fatalf("%d messages in a minute, the terminals are held back too much", sent)
	}
}

// One message per read of the terminal lost most of a large output and, after
// 200 drops, the connection.
func TestAFloodArrivesWholeInFewMessages(t *testing.T) {
	var (
		mu       sync.Mutex
		messages int
		got      = map[string]*bytes.Buffer{"a": {}, "b": {}}
	)
	c := newSlowClient(t, fastUplink, func(_ int, data []byte) {
		var m struct{ Type, SessionID, Data string }
		if err := json.Unmarshal(data, &m); err != nil || m.Type != "terminal_output" {
			t.Errorf("unexpected message %.80q", data)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		messages++
		got[m.SessionID].WriteString(m.Data)
	})
	defer startWriter(t, c)()

	const pieces = 2000
	var wg sync.WaitGroup
	want := map[string]string{}
	for id := range got {
		var all strings.Builder
		for i := range pieces {
			fmt.Fprintf(&all, "%s %d 日本語 🙂\r\n", id, i)
		}
		output := all.String()
		want[id] = output
		wg.Go(func() {
			for _, line := range strings.SplitAfter(output, "\n") {
				if err := c.SendTerminalOutput(id, []byte(line)); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	eventually(t, "all output at the server", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return got["a"].Len() >= len(want["a"]) && got["b"].Len() >= len(want["b"])
	})
	mu.Lock()
	defer mu.Unlock()
	for id := range got {
		if got[id].String() != want[id] {
			t.Errorf("the output of %s arrived changed", id)
		}
	}
	if messages > serverBurst {
		t.Errorf("%d messages for %d pieces, the server allows %d at once", messages, 2*pieces, serverBurst)
	}
}

func TestAFullTerminalWaitsUntilItsOutputIsTaken(t *testing.T) {
	lane, stop := newTerminalLane(), make(chan struct{})
	piece := bytes.Repeat([]byte("é"), 2048)
	for range maxTerminalPending / len(piece) {
		lane.add("busy", piece, stop)
	}
	added := make(chan bool)
	add := func() { added <- lane.add("busy", piece, stop) }
	go add()
	select {
	case <-added:
		t.Fatal("output was taken in beyond the limit")
	case <-time.After(50 * time.Millisecond):
	}
	if !lane.add("other", piece, stop) {
		t.Fatal("a full terminal holds up another one")
	}

	for range 2 {
		id, data, _ := lane.take(time.Now())
		if len(data) > maxTerminalPending || !utf8.Valid(data) {
			t.Fatalf("%s: %d bytes, whole characters: %v", id, len(data), utf8.Valid(data))
		}
	}
	if !<-added {
		t.Fatal("the terminal did not go on")
	}

	for range maxTerminalPending/len(piece) - 1 {
		lane.add("busy", piece, stop)
	}
	go add()
	close(stop)
	if <-added {
		t.Fatal("output was taken in after the stop")
	}
}

func TestAQuietTerminalGoesBeforeBusyOnes(t *testing.T) {
	lane, never := newTerminalLane(), make(chan struct{})
	now := time.Now()
	for i := range 2 * terminalBurst {
		for _, id := range []string{"busy1", "busy2", "busy3"} {
			lane.add(id, []byte("x"), never)
		}
		if i < terminalBurst {
			lane.take(now)
		}
	}
	if _, data, wait := lane.take(now); data != nil || wait != terminalInterval {
		t.Fatalf("after the burst: %q, wait %v", data, wait)
	}
	lane.add("quiet", []byte("k"), never)
	if id, _, _ := lane.take(now.Add(terminalInterval)); id != "quiet" {
		t.Fatalf("%s goes first", id)
	}
}

func TestTerminalOutputPassesAFullSendQueue(t *testing.T) {
	c := newTestClient("http://localhost", noopHandler)
	for range cap(c.sendChan) {
		c.sendChan <- []byte("filler")
	}
	if err := c.SendTerminalOutput("sess-1", []byte("data")); err != nil {
		t.Fatal(err)
	}
	if out, _ := c.nextOutbound(nil, new(int)); !strings.Contains(string(out.text), "terminal_output") {
		t.Fatalf("%q goes first", out.text)
	}
}

func TestALargeTextMessageGetsMoreTime(t *testing.T) {
	if small, large := writeWaitFor(5000), writeWaitFor(90_000); small != writeWait || large != 3*writeWait {
		t.Fatalf("small %v, large %v", small, large)
	}
}
