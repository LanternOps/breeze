package websocket

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeResultStore stands in for the heartbeat's outbox: it owns the results
// until OnResultAcked (#14621).
type fakeResultStore struct {
	mu       sync.Mutex
	entries  map[string]storedForTest
	nextGen  uint64
	loads    int
	acked    []string
	rejected []string
}

type storedForTest struct {
	result CommandResult
	gen    uint64
}

func attachStore(c *Client, results ...CommandResult) *fakeResultStore {
	s := &fakeResultStore{entries: map[string]storedForTest{}}
	for _, r := range results {
		s.put(r)
	}
	settle := func(id string, gen uint64, list *[]string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		*list = append(*list, id)
		if s.entries[id].gen == gen {
			delete(s.entries, id)
		}
	}
	c.OnResultAcked = func(id string, gen uint64) { settle(id, gen, &s.acked) }
	c.OnResultRejected = func(id string, gen uint64) { settle(id, gen, &s.rejected) }
	c.StoredResult = func(r CommandResult, _ []byte) uint64 {
		s.mu.Lock()
		defer s.mu.Unlock()
		if e, ok := s.entries[r.CommandID]; ok && reflect.DeepEqual(e.result, r) {
			return e.gen
		}
		return 0
	}
	c.LoadStoredResult = func(id string) (CommandResult, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.loads++
		e, ok := s.entries[id]
		return e.result, ok
	}
	return s
}

func (s *fakeResultStore) put(r CommandResult) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextGen++
	s.entries[r.CommandID] = storedForTest{r, s.nextGen}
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
			c.resends.dequeued(res.result.CommandID, res.storedGen, true)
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

	r.Stdout = "as stored"
	s.put(r)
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
	// An ack with no record (aged out) is no proof of what it answers. The next
	// connect sends the result again, and its ack counts then.
	s.put(CommandResult{CommandID: "cmd-2"})
	c.handleAckFrame(ackFrame("cmd-2"))
	if !s.holds("cmd-2") {
		t.Fatal("an ack for a frame this client has no record of deleted a stored result")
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
	s.put(outcome)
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
	s.put(outcome)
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
// command id, so it would be taken for a rejection of the real result. Nor does
// it hand anything off: the other delivery may not have stored its result yet.
func TestDuplicateMarkerIsNotSent(t *testing.T) {
	c := newTestClient("http://localhost", func(Command) CommandResult { return CommandResult{Status: "duplicate"} })
	handed := 0
	c.OnResultHandedOff = func(CommandResult) { handed++ }
	c.OnResultWriteFailed = func(CommandResult) { t.Error("a duplicate marker reached the outbox") }
	c.processCommand(Command{ID: "cmd-1", Type: "run_script"})
	if n := len(c.resultChan); n != 0 || c.resends.tracked("cmd-1") {
		t.Fatalf("%d frames queued for a duplicate marker, want 0", n)
	}
	if handed != 0 {
		t.Fatalf("handed off %d times, want 0", handed)
	}
}

// Whatever became of the outcome's own frame, the answer to the "started" reply
// under the same id must not delete the stored outcome.
func TestAnswerToAnotherFrameNeverSettlesTheStoredResult(t *testing.T) {
	reply := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed", Stdout: "started"}
	outcome := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "failed"}
	invalid := []byte(`{"type":"error","code":"INVALID_MESSAGE","messageType":"command_result","commandId":"cmd-1"}`)
	budget := []byte(`{"type":"error","code":"MESSAGE_RATE_BUDGET_EXCEEDED","messageType":"command_result","commandId":"cmd-1"}`)
	send := func(t *testing.T, c *Client, r CommandResult) {
		t.Helper()
		if err := c.SendResult(r); err != nil {
			t.Fatal(err)
		}
	}
	bothWritten := func(t *testing.T, c *Client) {
		send(t, c, reply)
		send(t, c, outcome)
		transmit(c)
	}
	for name, run := range map[string]func(t *testing.T, c *Client){
		"the outcome was refused by a full channel": func(t *testing.T, c *Client) {
			send(t, c, reply)
			transmit(c)
			for len(c.resultChan) < cap(c.resultChan) {
				c.resultChan <- outboundResult{}
			}
			if c.SendResult(outcome) == nil {
				t.Fatal("setup: the channel is not full")
			}
		},
		"the outcome was written to an earlier connection": func(t *testing.T, c *Client) {
			send(t, c, outcome)
			transmit(c)
			c.resends.connectionReset()
			send(t, c, reply)
			transmit(c)
		},
		"nothing was written to this connection": func(t *testing.T, c *Client) {
			send(t, c, outcome)
			transmit(c)
			c.resends.connectionReset()
		},
		"the outcome never went out": func(t *testing.T, c *Client) {
			send(t, c, outcome)
			res := <-c.resultChan
			c.resends.dequeued("cmd-1", res.storedGen, false)
			send(t, c, reply)
			transmit(c)
		},
		"the record of the reply gave way to other results": func(t *testing.T, c *Client) {
			send(t, c, reply)
			transmit(c)
			for i := range 17 { // past the byte cap
				send(t, c, CommandResult{Type: "command_result", CommandID: fmt.Sprintf("http-req-%d", i), Status: "completed", Stdout: strings.Repeat("x", 1<<20)})
			}
			send(t, c, outcome)
			transmit(c)
		},
		"the attempts were used up while the reply waits for its answer": func(t *testing.T, c *Client) {
			send(t, c, reply)
			transmit(c)
			for range resultResendMaxAttempts + 1 {
				send(t, c, reply)
				transmit(c)
				c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
				c.resends.mu.Lock()
				if e := c.resends.entries["cmd-1"]; e != nil && e.timer != nil {
					e.timer.Stop() // the test sends in its place
					e.timer = nil
				}
				c.resends.mu.Unlock()
			}
			send(t, c, outcome)
			transmit(c)
		},
		"one of the two could not be recorded": func(t *testing.T, c *Client) {
			bothWritten(t, c)
			c.handleServerErrorFrame(processingFailedFrame("cmd-1"))
		},
		"one of the two was dropped": func(t *testing.T, c *Client) {
			bothWritten(t, c)
			c.handleServerErrorFrame(budget)
		},
		"one of the two was refused": func(t *testing.T, c *Client) {
			bothWritten(t, c)
			c.handleServerErrorFrame(invalid)
		},
	} {
		t.Run(name, func(t *testing.T) {
			c := newUnconnectedResendClient(time.Hour)
			s := attachStore(c, outcome)
			run(t, c)
			c.handleAckFrame(ackFrame("cmd-1"))
			if !s.holds("cmd-1") {
				t.Fatal("the outcome is gone without an answer of its own")
			}
			for len(c.resultChan) > 0 {
				<-c.resultChan
			}
			c.resends.connectionReset()
			send(t, c, outcome)
			transmit(c)
			c.handleAckFrame(ackFrame("cmd-1"))
			if s.holds("cmd-1") {
				t.Fatal("its own ack did not settle it")
			}
		})
	}
}

// No answer comes for a frame that was never written, so none is waited for.
func TestUnwrittenFrameDoesNotBlockTheAck(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}
	s := attachStore(c, r)
	for _, written := range []bool{false, true} {
		if err := c.SendResult(r); err != nil {
			t.Fatal(err)
		}
		res := <-c.resultChan
		c.resends.dequeued("cmd-1", res.storedGen, written)
	}
	c.handleAckFrame(ackFrame("cmd-1"))
	if s.holds("cmd-1") {
		t.Fatal("the ack of the frame that went out did not settle the result")
	}
}

// The outcome went into the channel before the "started" reply, and its write
// failed. The reply still queued is no reason to skip the outcome's replay.
func TestReplaySendsAnOutcomeWhoseFrameWasLost(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	outcome := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "failed"}
	attachStore(c, outcome)
	for _, r := range []CommandResult{outcome, {Type: "command_result", CommandID: "cmd-1", Status: "completed", Stdout: "started"}} {
		if err := c.SendResult(r); err != nil {
			t.Fatal(err)
		}
	}
	res := <-c.resultChan
	c.resends.dequeued("cmd-1", res.storedGen, true)
	c.resends.connectionReset()
	if err := c.ReplayResult(outcome); err != nil {
		t.Fatal(err)
	}
	for _, r := range transmit(c) {
		if r.Status == "failed" {
			return
		}
	}
	t.Fatal("the outcome was not sent on the new connection")
}

// Random orders of sends, writes, answers and reconnects for one id that has an
// interim reply and up to three results. A stored result never goes before it
// was answered for, and a reconnect always puts it on its way again.
func TestAnswersInAnyOrderNeverLoseAStoredResult(t *testing.T) {
	invalid := []byte(`{"type":"error","code":"INVALID_MESSAGE","messageType":"command_result","commandId":"cmd-1"}`)
	budget := []byte(`{"type":"error","code":"MESSAGE_RATE_BUDGET_EXCEEDED","messageType":"command_result","commandId":"cmd-1"}`)
	type answer struct {
		frame   []byte
		final   bool
		content int
	}
	run := func(t *testing.T, seed uint64, maxBytes int) {
		rng := rand.New(rand.NewPCG(seed, 7))
		c := newUnconnectedResendClient(time.Hour)
		c.resends.maxBytes = maxBytes
		s := attachStore(c)
		content := func(n int) CommandResult { // 0 is the interim reply
			return CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed", ExitCode: n, Interim: n == 0}
		}
		var steps []string
		var written []int // unanswered on this connection
		var answers []answer
		answered := map[int]bool{}
		last := 0
		for range 30 {
			step := rng.IntN(11)
			steps = append(steps, fmt.Sprint(step))
			switch step {
			case 0:
				_ = c.SendResult(content(0))
			case 1:
				if last < 3 {
					last++
					s.put(content(last))
					_ = c.SendResult(content(last))
				}
			case 2:
				if last > 0 && s.holds("cmd-1") {
					_ = c.ReplayResult(content(last))
				}
			case 3, 4: // the write pump
				if len(c.resultChan) > 0 {
					res := <-c.resultChan
					c.resends.dequeued(res.result.CommandID, res.storedGen, true)
					if res.result.CommandID == "cmd-1" {
						written = append(written, res.result.ExitCode)
					}
				}
			case 5, 6: // the server, in any order
				if len(written) > 0 {
					i := rng.IntN(len(written))
					n := written[i]
					written = slices.Delete(written, i, i+1)
					switch rng.IntN(6) {
					case 0, 1:
						answers = append(answers, answer{ackFrame("cmd-1"), true, n})
					case 2:
						answers = append(answers, answer{processingFailedFrame("cmd-1"), false, n})
					case 3:
						answers = append(answers, answer{invalid, true, n})
					case 4:
						answers = append(answers, answer{budget, false, n})
					}
				}
			case 7, 8: // the read pump
				if len(answers) > 0 {
					a := answers[0]
					answers = answers[1:]
					answered[a.content] = answered[a.content] || a.final
					if strings.Contains(string(a.frame), `"ack"`) {
						c.handleAckFrame(a.frame)
					} else {
						c.handleServerErrorFrame(a.frame)
					}
				}
			case 9: // a reconnect and its replay
				written, answers = nil, nil
				c.resends.connectionReset()
				if last > 0 && s.holds("cmd-1") {
					_ = c.ReplayResult(content(last))
					onItsWay := false
					for range len(c.resultChan) {
						res := <-c.resultChan
						onItsWay = onItsWay || (res.result.CommandID == "cmd-1" && res.result.ExitCode == last)
						c.resultChan <- res
					}
					if !onItsWay {
						t.Fatalf("seed %d: result %d is not sent on the new connection (steps %v)", seed, last, steps)
					}
				}
			case 10:
				_ = c.SendResult(CommandResult{Type: "command_result", CommandID: "mon-1", Status: "completed"})
			}
			if last > 0 && !answered[last] && !s.holds("cmd-1") {
				t.Fatalf("seed %d: result %d is gone without an answer (steps %v)", seed, last, steps)
			}
		}
	}
	for name, maxBytes := range map[string]int{"plenty of memory": resultResendMaxBytes, "no memory for copies": 1} {
		t.Run(name, func(t *testing.T) {
			for seed := range uint64(3_000) {
				run(t, seed, maxBytes)
			}
		})
	}
}

// A replay on a live connection skips what is already on its way there.
func TestReplayResultSkipsAFrameStillUnanswered(t *testing.T) {
	c := newUnconnectedResendClient(time.Hour)
	r := CommandResult{Type: "command_result", CommandID: "cmd-1", Status: "completed"}
	s := attachStore(c, r)
	replay := func(want int, when string) {
		t.Helper()
		if err := c.ReplayResult(r); err != nil {
			t.Fatal(err)
		}
		if n := len(transmit(c)); n != want {
			t.Fatalf("%s: %d frames, want %d", when, n, want)
		}
	}
	replay(1, "first")
	replay(0, "unanswered")
	c.resends.dropped("cmd-1")
	replay(1, "dropped by the server")
	c.resends.connectionReset()
	replay(1, "on a new connection")
	r.Stdout = "new content"
	s.put(r)
	replay(1, "other content")

	if err := c.ReplayResult(r); err != nil || len(c.resultChan) != 0 {
		t.Fatalf("sent again: %v", err)
	}
	unstored := CommandResult{Type: "command_result", CommandID: "mon-1", Status: "completed"}
	for range 2 {
		if err := c.ReplayResult(unstored); err != nil {
			t.Fatal(err)
		}
	}
	if len(c.resultChan) != 2 {
		t.Fatal("a result that is not kept until acknowledged was skipped")
	}
}

// A frame can wait in the send channel for longer than the resend TTL (the
// pump is stuck on a dead link, the outage is long). Its record counts it, so
// it must outlive the TTL: otherwise the ack of a backup's "started" reply
// would settle the outcome sent after it.
func TestAFrameQueuedPastTheTTLStillCounts(t *testing.T) {
	setup := func() (*sentResultTracker, *time.Time) {
		now := time.Unix(1_000, 0)
		tr := newBoundedTracker(100, 1<<20, time.Minute, &now)
		tr.record(CommandResult{CommandID: "x"}, 10, 0) // "started"
		now = now.Add(2 * time.Minute)
		return tr, &now
	}
	ackStartedOnly := func(t *testing.T, tr *sentResultTracker) {
		t.Helper()
		if gen, settled := tr.ack("x"); settled || gen != 0 {
			t.Fatalf("the ack of the started reply settled the outcome (gen %d)", gen)
		}
		if gen, settled := tr.ack("x"); !settled || gen != 7 {
			t.Fatalf("the ack of the outcome: gen %d settled %v, want 7 true", gen, settled)
		}
	}

	t.Run("written before the outcome is recorded", func(t *testing.T) {
		tr, _ := setup()
		tr.dequeued("x", 0, true)
		tr.record(CommandResult{CommandID: "x"}, 10, 7)
		tr.dequeued("x", 7, true)
		ackStartedOnly(t, tr)
	})
	t.Run("written after the outcome is recorded", func(t *testing.T) {
		tr, _ := setup()
		tr.record(CommandResult{CommandID: "x"}, 10, 7)
		tr.dequeued("x", 0, true)
		tr.dequeued("x", 7, true)
		ackStartedOnly(t, tr)
	})
	t.Run("late failure answer while a frame is queued", func(t *testing.T) {
		tr, now := setup()
		tr.dequeued("x", 0, true)
		tr.record(CommandResult{CommandID: "x"}, 10, 0)
		*now = now.Add(2 * time.Minute)
		tr.onProcessingFailed("x", func(string, CommandResult, bool) { t.Error("resent an expired entry") })
		tr.dequeued("x", 0, true) // the second "started"
		tr.record(CommandResult{CommandID: "x"}, 10, 7)
		tr.dequeued("x", 7, true)
		ackStartedOnly(t, tr)
	})
}

// Undoing the record of a refused result must leave the count of another frame
// for the same id that was queued in the meantime.
func TestRefusedResultKeepsTheCountOfAnotherFrame(t *testing.T) {
	now := time.Unix(1_000, 0)
	tr := newBoundedTracker(100, 1<<20, time.Hour, &now)
	created := tr.record(CommandResult{CommandID: "x"}, 10, 7) // the outcome
	tr.record(CommandResult{CommandID: "x"}, 10, 0)            // "started" takes the last slot
	tr.refused("x", created)
	tr.dequeued("x", 0, true)
	tr.record(CommandResult{CommandID: "x"}, 10, 7) // replay
	tr.dequeued("x", 7, true)
	if gen, settled := tr.ack("x"); settled || gen != 0 {
		t.Fatalf("the ack of the started reply settled the outcome (gen %d)", gen)
	}

	// With nothing else on the way the record goes, as before.
	tr.refused("y", tr.record(CommandResult{CommandID: "y"}, 10, 0))
	if tr.tracked("y") {
		t.Fatal("a refused result left a record")
	}
}

// Making room, and a stored result that is gone, must not lose a count either.
func TestRecordsWithAQueuedFrameAreKept(t *testing.T) {
	now := time.Unix(1_000, 0)
	tr := newBoundedTracker(2, 1<<20, time.Hour, &now)
	tr.record(CommandResult{CommandID: "queued"}, 10, 0)
	now = now.Add(time.Second)
	tr.record(CommandResult{CommandID: "sent"}, 10, 0)
	tr.dequeued("sent", 0, true)
	now = now.Add(time.Second)
	tr.record(CommandResult{CommandID: "new"}, 10, 0)
	if !tr.tracked("queued") || tr.tracked("sent") {
		t.Fatal("eviction took the record whose frame is still queued")
	}
	tr.forget("queued")
	if !tr.tracked("queued") {
		t.Fatal("forget dropped the count of a queued frame")
	}
}
