package websocket

import (
	"encoding/json"
	"slices"
	"sync"
	"testing"
	"time"
)

// fakeResultStore stands in for the heartbeat's outbox: it owns the results
// until OnResultAcked (#14621).
type fakeResultStore struct {
	mu       sync.Mutex
	entries  map[string]CommandResult
	loads    int
	acked    []string
	rejected []string
}

func attachStore(c *Client, results ...CommandResult) *fakeResultStore {
	s := &fakeResultStore{entries: map[string]CommandResult{}}
	for _, r := range results {
		s.entries[r.CommandID] = r
	}
	drop := func(id string, list *[]string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		*list = append(*list, id)
		delete(s.entries, id)
	}
	c.OnResultAcked = func(id string) { drop(id, &s.acked) }
	c.OnResultRejected = func(id string) { drop(id, &s.rejected) }
	c.HasStoredResult = func(id string) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		_, ok := s.entries[id]
		return ok
	}
	c.LoadStoredResult = func(id string) (CommandResult, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.loads++
		r, ok := s.entries[id]
		return r, ok
	}
	return s
}

func (s *fakeResultStore) holds(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.entries[id]
	return ok
}

// transmit takes the queued frames as the write pump would, and returns them.
func transmit(c *Client) []CommandResult {
	var out []CommandResult
	for {
		select {
		case res := <-c.resultChan:
			c.resends.dequeued(res.result.CommandID, true)
			out = append(out, res.result)
		default:
			return out
		}
	}
}

func TestTrackerResendsFromDiskEntry(t *testing.T) {
	c := newUnconnectedResendClient(time.Millisecond)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed", Stdout: "as sent"}
	s := attachStore(c, r)
	if err := c.SendResult(r); err != nil {
		t.Fatal(err)
	}
	transmit(c)

	c.resends.mu.Lock()
	e := *c.resends.entries["cmd-1"]
	total := c.resends.totalBytes
	c.resends.mu.Unlock()
	if e.result.CommandID != "" || e.result.Stdout != "" || total != 0 {
		t.Fatalf("the tracker holds a copy of a stored result: %+v, %d bytes", e.result, total)
	}

	s.mu.Lock()
	r.Stdout = "as stored"
	s.entries["cmd-1"] = r
	s.mu.Unlock()
	c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
	waitFor(t, "the resend", func() bool { return len(c.resultChan) == 1 })
	if got := transmit(c); got[0].Stdout != "as stored" {
		t.Fatalf("resent %+v, want the stored entry", got[0])
	}

	// Acknowledged over REST while a resend waits: nothing left to send.
	c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
	s.mu.Lock()
	delete(s.entries, "cmd-1")
	s.mu.Unlock()
	waitFor(t, "the record to go", func() bool { return !c.resends.tracked("cmd-1") })
	if got := transmit(c); len(got) != 0 {
		t.Fatalf("resent %+v after the entry was gone", got)
	}
}

func TestTrackerStopsAfterThreeAttempts(t *testing.T) {
	s := &resultServer{received: map[string]int{}, reply: func(id string, _ int) []byte { return processingFailedFrame(id) }}
	c, stop := startResendClient(t, s)
	defer stop()
	r := CommandResult{Type: "command_result", CommandID: "cmd-cap", Status: "completed"}
	store := attachStore(c, r)
	if err := c.SendResult(r); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the tracker to give up", func() bool { return s.count("cmd-cap") >= 4 && !c.resends.tracked("cmd-cap") })
	settle()
	if got := s.count("cmd-cap"); got != 4 {
		t.Fatalf("server received %d frames, want 1 send and 3 resends", got)
	}
	if !store.holds("cmd-cap") {
		t.Fatal("giving up for this connection dropped the stored result; the next connect must send it again")
	}
}

func TestReconnectReplayDoesNotCountAgainstTrackerCap(t *testing.T) {
	c := newUnconnectedResendClient(time.Millisecond)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}
	attachStore(c, r)
	for range 10 { // ten reconnects, each replaying the result
		c.resends.connectionReset()
		if err := c.SendResult(r); err != nil {
			t.Fatal(err)
		}
		transmit(c)
	}
	for i := 1; i <= resultResendMaxAttempts; i++ {
		c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
		waitFor(t, "a resend after the replays", func() bool { return len(c.resultChan) == 1 })
		transmit(c)
	}
	c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
	settle()
	if got := transmit(c); len(got) != 0 {
		t.Fatal("resent past the cap")
	}
}

func TestAckClearsTrackerAndOutbox(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}
	s := attachStore(c, r)
	if err := c.SendResult(r); err != nil {
		t.Fatal(err)
	}
	transmit(c)
	c.handleAckFrame(ackFrame("cmd-1"))
	if c.resends.tracked("cmd-1") || s.holds("cmd-1") {
		t.Fatal("the ack left the record or the stored entry behind")
	}
	// An ack with no record (aged out, or sent by the previous process) still
	// reaches the owner.
	s.entries["cmd-2"] = CommandResult{CommandID: "cmd-2"}
	c.handleAckFrame(ackFrame("cmd-2"))
	if s.holds("cmd-2") {
		t.Fatal("an ack for an untracked id did not reach the owner")
	}
}

// A backup answers "started" and later sends its outcome under the same id.
// The answer to the first frame must not delete the stored outcome.
func TestAckForAnEarlierFrameDoesNotSettleALaterOne(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	outcome := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "failed"}
	s := attachStore(c, outcome)
	send := func(r CommandResult) {
		t.Helper()
		if err := c.SendResult(r); err != nil {
			t.Fatal(err)
		}
	}

	send(CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"})
	transmit(c)
	send(outcome) // queued, not yet written
	c.handleAckFrame(ackFrame("cmd-1"))
	if !s.holds("cmd-1") {
		t.Fatal("the answer to the first frame settled one still queued")
	}
	transmit(c)
	c.handleAckFrame(ackFrame("cmd-1"))
	if s.holds("cmd-1") {
		t.Fatal("the outcome's own ack did not settle it")
	}

	// Both written before the first answer; the server answers one with an
	// error, one with an ack.
	s.entries["cmd-1"] = outcome
	send(outcome)
	send(outcome)
	transmit(c)
	c.handleServerErrorFrame([]byte(`{"type":"error","code":"MESSAGE_RATE_BUDGET_EXCEEDED","messageType":"command_result","commandId":"cmd-1"}`))
	if !s.holds("cmd-1") {
		t.Fatal("a dropped frame settled the result")
	}
	c.handleAckFrame(ackFrame("cmd-1"))
	if s.holds("cmd-1") {
		t.Fatal("the last answer, an ack, did not settle it")
	}

	// Frames written to a socket that is gone are never answered.
	s.entries["cmd-1"] = outcome
	send(outcome)
	transmit(c)
	c.resends.connectionReset()
	send(outcome)
	transmit(c)
	c.handleAckFrame(ackFrame("cmd-1"))
	if s.holds("cmd-1") {
		t.Fatal("a frame lost with its connection still blocks the ack of its replay")
	}
}

func TestInvalidMessageRejectsTheStoredResult(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}
	s := attachStore(c, r)
	if err := c.SendResult(r); err != nil {
		t.Fatal(err)
	}
	transmit(c)
	frame, _ := json.Marshal(map[string]any{"type": "error", "code": "INVALID_MESSAGE", "messageType": "command_result", "commandId": "cmd-1"})
	c.handleServerErrorFrame(frame)
	if !slices.Equal(s.rejected, []string{"cmd-1"}) || len(s.acked) != 0 {
		t.Fatalf("rejected = %v, acked = %v", s.rejected, s.acked)
	}
}

// The server's schema has no "duplicate" status. Its rejection names only the
// command id, so it would be taken for a rejection of the real result.
func TestDuplicateMarkerIsNotSent(t *testing.T) {
	c := newTestClient("http://localhost", func(Command) CommandResult { return CommandResult{Status: "duplicate"} })
	handed := 0
	c.OnResultHandedOff = func(CommandResult) { handed++ }
	c.OnResultWriteFailed = func(CommandResult) { t.Error("a duplicate marker reached the outbox") }
	c.processCommand(Command{ID: "cmd-1", Type: "run_script"})
	if n := len(c.resultChan); n != 0 || c.resends.tracked("cmd-1") {
		t.Fatalf("%d frames queued for a duplicate marker, want 0", n)
	}
	if handed != 1 {
		t.Fatalf("handed off %d times, want 1", handed)
	}
}
