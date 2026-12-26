package netguard

import (
	"context"
	"encoding/binary"
	"errors"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/netattach"
)

// macMessage is a read of the macOS routing socket.
func macMessage(kind byte, flags uint32) []byte {
	b := make([]byte, 92)
	binary.LittleEndian.PutUint16(b, uint16(len(b)))
	b[2], b[3] = 5, kind
	binary.LittleEndian.PutUint32(b[8:], flags)
	return b
}

var (
	macLink      = macMessage(0xe, 0)
	macNeighbour = macMessage(0x1, 0x1|0x4|0x400|0x20000)
)

// macRead does what the reader of macOS does with one read.
func (w *world) macRead(t *testing.T, b []byte) {
	if networkcontext.RoutingChange(b) {
		w.mark(t)
	}
	w.tell(t)
}

// platforms are the ways in which a system reports a link that went down and is up
// again before anything can be read.
var platforms = map[string]struct {
	link   linkState // when the session begins
	report func(t *testing.T, w *world)
}{
	// The link is counted, but no recheck may be needed to stop the sending.
	"linux": {linkState{running: true, changes: 2, counted: true}, func(t *testing.T, w *world) {
		w.apply(func(w *world) { w.links[4] = linkState{running: true, changes: 4, counted: true} })
		w.fire(t)
	}},
	// Counted in the callback; the goroutine that asks for the recheck runs late.
	"windows": {linkState{running: true}, func(t *testing.T, w *world) {
		w.mark(t)
		time.Sleep(20 * time.Millisecond)
		w.tell(t)
	}},
	"macos": {linkState{running: true}, func(t *testing.T, w *world) { w.macRead(t, macLink) }},
}

// sends notes what a few workers of one session send. They run half a millisecond
// beside the clock of the test, so that before and after are never the same moment.
type sends struct {
	mu sync.Mutex
	at []time.Time
	wg sync.WaitGroup
}

func (l *sends) start(s *Session, workers int) {
	for i := range workers {
		age := []time.Duration{CredentialProofAge, ProbeProofAge}[i%2]
		l.wg.Go(func() {
			time.Sleep(time.Millisecond / 2)
			for {
				if s.Binding().AwaitProof(s.Context(), age) != nil {
					return
				}
				if s.Binding().MaySend("probe") {
					l.mu.Lock()
					l.at = append(l.at, time.Now())
					l.mu.Unlock()
				}
				select {
				case <-time.After(time.Millisecond):
				case <-s.Context().Done():
				}
			}
		})
	}
}

func (l *sends) between(from, to time.Time) (n int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, at := range l.at {
		if at.After(from) && at.Before(to) {
			n++
		}
	}
	return n
}

func slowReads(d time.Duration) {
	inner := currentAttachments
	currentAttachments = func(ctx context.Context) ([]netattach.Attachment, bool, error) {
		time.Sleep(d)
		return inner(ctx)
	}
}

// The link is up again, at another router, before the tables are read. The last
// proof is a second old. Nothing may be sent from the report on.
func TestReport_NothingIsSentAfterAMove(t *testing.T) {
	for name, p := range platforms {
		for read, slow := range map[string]time.Duration{"": 0, ", slow read": 2 * time.Second} {
			t.Run(name+read, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					w := ethernet(t)
					w.apply(func(w *world) { w.links[4] = p.link })
					var log sends
					var all []*Session
					for range 10 {
						s := begin(t)
						all = append(all, s)
						log.start(s, 4)
					}
					time.Sleep(time.Second)
					slowReads(slow)
					moved := time.Now()
					w.setProof(4, otherMAC)
					p.report(t, w)
					for _, s := range all {
						<-s.Context().Done()
						if !changed(s) {
							t.Error(context.Cause(s.Context()))
						}
					}
					log.wg.Wait()
					if before, after := log.between(time.Time{}, moved), log.between(moved, moved.Add(time.Hour)); before == 0 || after != 0 {
						t.Fatalf("%d sent before the move, %d after it", before, after)
					}
				})
			})
		}
	}
}

// A report that turns out to be nothing holds the senders for one recheck and one
// proof, and then they go on.
func TestReport_CostsOneRecheckAndOneProof(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var log sends
		log.start(s, 8)
		time.Sleep(time.Second)
		slowReads(30 * time.Millisecond)
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(5 * time.Millisecond) } })
		before := w.proveCalls(4)
		reported := time.Now()
		w.fire(t)
		time.Sleep(200 * time.Millisecond)
		if held, on := log.between(reported, reported.Add(35*time.Millisecond)), log.between(reported.Add(35*time.Millisecond), reported.Add(40*time.Millisecond)); held != 0 || on == 0 || w.proveCalls(4) != before+1 {
			t.Fatalf("%d sent during the hold, %d after it, %d proofs", held, on, w.proveCalls(4)-before)
		}
		s.Close()
		log.wg.Wait()
	})
}

// The proof that is under way when a report comes in may still be the old
// router's.
func TestReport_DuringAProofThatProofDoesNotCount(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var log sends
		log.start(s, 4)
		time.Sleep(time.Second)
		calls := 0
		w.apply(func(w *world) {
			w.onProve = func(uint32) {
				time.Sleep(10 * time.Millisecond)
				if calls++; calls == 1 {
					w.mark(t) // and nobody tells the hub yet
				}
				if calls == 2 {
					if s.Binding().MaySend("probe") { // one that comes along just now
						t.Error("the first proof counts")
					}
					w.setProof(4, otherMAC)
				}
			}
		})
		reported := time.Now()
		w.fire(t)
		<-s.Context().Done()
		log.wg.Wait()
		if n := log.between(reported, reported.Add(time.Hour)); n != 0 || calls != 2 || !changed(s) {
			t.Fatalf("%d sent, %d proofs, %v", n, calls, context.Cause(s.Context()))
		}
	})
}

func TestReprove_ReportDuringTheProofIsProvenAgain(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	calls := 0
	w.apply(func(w *world) {
		w.onProve = func(uint32) {
			if calls++; calls == 1 {
				w.mark(t)
			}
		}
	})
	if err := s.Reprove(context.Background()); err != nil || calls != 2 {
		t.Fatal(err, calls)
	}
}

func TestReport_TwoCloseTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var log sends
		log.start(s, 8)
		time.Sleep(time.Second)
		slowReads(20 * time.Millisecond)
		before := w.proveCalls(4)
		first := time.Now()
		w.fire(t)
		time.Sleep(10 * time.Millisecond) // the first recheck reads
		w.fire(t)
		time.Sleep(time.Second)
		// The second recheck reads 50 ms after the first, for 20 ms.
		if n := log.between(first, first.Add(70*time.Millisecond)); n != 0 || w.proveCalls(4)-before > 2 || s.Context().Err() != nil {
			t.Fatalf("%d sent, %d proofs, %v", n, w.proveCalls(4)-before, s.Context().Err())
		}
		if log.between(first.Add(time.Second/2), time.Now()) == 0 {
			t.Fatal("nothing is sent any more")
		}
		s.Close()
		log.wg.Wait()
	})
}

func TestReport_NetworkThatDoesNotSettleEndsTheSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var log sends
		log.start(s, 4)
		time.Sleep(time.Second)
		slowReads(5 * time.Millisecond)
		began := time.Now()
		for s.Context().Err() == nil && time.Since(began) < time.Minute {
			w.fire(t)
			time.Sleep(3 * time.Millisecond)
		}
		log.wg.Wait()
		if took := time.Since(began); took < settleTimeout-time.Second || took > settleTimeout+time.Second {
			t.Errorf("ended after %s", took)
		}
		if cause := context.Cause(s.Context()); !changed(s) || !strings.Contains(cause.Error(), "the network does not settle") {
			t.Error(cause)
		}
		if n := log.between(began, time.Now()); n != 0 {
			t.Errorf("%d sent", n)
		}
	})
}

// Reports with a pause between them, for much longer than the limit.
func TestReport_NetworkWithPausesGoesOn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var log sends
		log.start(s, 4)
		for range 120 {
			w.fire(t)
			time.Sleep(500 * time.Millisecond)
		}
		if s.Context().Err() != nil || log.between(time.Now().Add(-time.Second), time.Now()) == 0 {
			t.Fatal(context.Cause(s.Context()))
		}
		s.Close()
		log.wg.Wait()
	})
}

// On macOS a scan of a /24 and its proofs make neighbour entries, which are
// messages on the routing socket. They cost no proof; a link message still stops
// the sending.
func TestReport_NeighbourMessagesOfAScanAreNone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		w.apply(func(w *world) { w.onProve = func(uint32) { w.macRead(t, macNeighbour) } })
		scan := func(messages bool) int {
			before := w.proveCalls(4)
			for range 256 {
				if err := s.Binding().AwaitProof(s.Context(), CredentialProofAge); err != nil || !s.Binding().MaySend("arp") {
					t.Fatal(err)
				}
				if messages {
					w.macRead(t, macNeighbour)
				}
				time.Sleep(100 * time.Millisecond)
			}
			return w.proveCalls(4) - before
		}
		quiet := scan(false)
		if with := scan(true); quiet == 0 || with > quiet {
			t.Fatalf("%d proofs with the messages, %d without", with, quiet)
		}
		w.apply(func(w *world) { w.onProve = nil })
		w.macRead(t, macLink)
		if s.Binding().MaySend("arp") {
			t.Fatal("a link message did not stop the sending")
		}
		before := w.proveCalls(4)
		if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); err != nil || w.proveCalls(4) != before+1 {
			t.Fatal(err, w.proveCalls(4)-before)
		}
	})
}

// Senders look at the count without a lock: neither the hub nor another sender can
// make them wait, or keep a report from them.
func TestReport_IsSeenWithoutTheLocks(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	waitRecheck(t)
	if !s.Binding().MaySend("probe") {
		t.Fatal("held without a report")
	}
	sharedHub.mu.Lock()
	s.proof.mu.Lock()
	done := make(chan bool, 1)
	go func() {
		fresh := s.Binding().AwaitProof(s.Context(), time.Hour) == nil
		w.mark(t)
		done <- fresh && !s.Binding().MaySend("probe")
	}()
	select {
	case ok := <-done:
		if !ok {
			t.Error("sent after the report")
		}
	case <-time.After(5 * time.Second):
		t.Error("a sender waits for a lock")
	}
	s.proof.mu.Unlock()
	sharedHub.mu.Unlock()
}

// On Linux the kernel may tell of a lost link late. Its count does not wait.
func TestReport_LinkCountStopsTheSendingBeforeTheReport(t *testing.T) {
	w := ethernet(t)
	counted := linkState{running: true, changes: 2, counted: true}
	w.apply(func(w *world) { w.links[4] = counted })
	var movedMu sync.Mutex
	moved, closed := false, false
	watchCarrier = func(name string, changes uint64) (func() bool, func(), error) {
		if name != "Ethernet" || changes != 2 {
			t.Error(name, changes)
		}
		return func() bool { movedMu.Lock(); defer movedMu.Unlock(); return moved }, func() { closed = true }, nil
	}
	s := begin(t)
	if !s.Binding().MaySend("probe") {
		t.Fatal("held without a change")
	}
	_, next := s.Binding().Reported()
	movedMu.Lock()
	moved = true
	movedMu.Unlock()
	w.apply(func(w *world) { w.links[4] = linkState{running: true, changes: 4, counted: true} })
	if s.Binding().MaySend("probe") || next.Err() == nil {
		t.Fatal("sent after the link was lost")
	}
	if err := s.Binding().AwaitProof(context.Background(), ProbeProofAge); !errors.Is(err, ErrNetworkChanged) || !changed(s) || !strings.Contains(err.Error(), "link") {
		t.Fatal(err)
	}
	if s.Close(); !closed {
		t.Fatal("the count is still open")
	}
}

func TestReport_UncountableLinkFailsBegin(t *testing.T) {
	w := ethernet(t)
	w.apply(func(w *world) { w.links[4] = linkState{running: true, counted: true} })
	watchCarrier = func(string, uint64) (func() bool, func(), error) { return nil, nil, errDenied }
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, errDenied) || !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

func TestObserver(t *testing.T) {
	w := ethernet(t)
	var mu sync.Mutex
	reports, proofs, holds, onTime, late := 0, 0, 0, 0, 0
	o := &Observer{
		Proof: func(_ time.Time, ok bool) {
			mu.Lock()
			defer mu.Unlock()
			if proofs++; !ok {
				t.Error("a proof failed")
			}
		},
		Report: func(uint64, time.Time) { mu.Lock(); reports++; mu.Unlock() },
		Hold: func(from, to time.Time, reported, ok bool) {
			mu.Lock()
			defer mu.Unlock()
			if holds++; !reported || !ok || to.Before(from) {
				t.Error(from, to, reported, ok)
			}
		},
		Send: func(_ string, _ time.Time, isLate bool) {
			mu.Lock()
			defer mu.Unlock()
			if isLate {
				late++
			} else {
				onTime++
			}
		},
	}
	s, err := Begin(WithObserver(context.Background(), o), []ExpectedGateway{gwA})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	begin(t) // one without
	s.Binding().MaySend("probe")
	w.fire(t)
	s.Binding().Sending("probe") // a write that did not ask
	if err := s.Binding().AwaitProof(context.Background(), ProbeProofAge); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if reports != 1 || proofs != 2 || holds != 1 || onTime != 1 || late != 1 { // Begin's, and the one after the report
		t.Fatal(reports, proofs, holds, onTime, late)
	}
}
