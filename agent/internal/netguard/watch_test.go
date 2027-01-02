package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
)

// streams are the open connections there are.
var streams = map[string]stream{
	"http": {kind: "http", age: CredentialProofAge},
	"tcp":  {kind: "tcp", age: ProbeProofAge},
	"dns":  {kind: "dns", age: ProbeProofAge},
}

// watched is a guarded connection over a pipe, so that a test can use the time of a
// bubble. ended is closed when it is.
type watched struct {
	conn  *gatedTCP
	ended chan struct{}
	at    time.Time // when it was closed

	mu   sync.Mutex
	sent []time.Time
}

func watch(a *Attempt, use stream) *watched {
	near, far := net.Pipe()
	c := &watched{conn: a.Binding().gateTCP(a.Context(), near, use, 0), ended: make(chan struct{})}
	go func() {
		defer close(c.ended)
		for buf := make([]byte, 16); ; {
			_, err := far.Read(buf)
			now := time.Now()
			if err != nil {
				c.at = now
				_ = far.Close()
				return
			}
			c.mu.Lock()
			c.sent = append(c.sent, now)
			c.mu.Unlock()
		}
	}()
	return c
}

func addresses(list ...string) (out []netip.AddrPort) {
	for _, a := range list {
		out = append(out, netip.MustParseAddrPort(a))
	}
	return out
}

// inBubble runs f with a session, a lease and an attempt whose proof is of now.
func inBubble(t *testing.T, f func(w *world, l *Lease, a *Attempt)) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		a := attempt(t, l)
		f(w, l, a)
		a.End()
		l.Release()
		time.Sleep(time.Minute) // proofs that were given up end
		synctest.Wait()
		wantNothingLeft(t)
	})
}

func silentGateway(w *world) {
	w.setProofErr(4, gatewayproof.ErrNoAnswer)
	w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(ProveTimeout) } })
}

// Whatever the age of the proof at which a connection opens or writes, it is closed
// before that proof reaches the limit when the gateway is silent from then on. That
// holds for a connection that only reads as well: the system answers what comes in.
func TestOpenConnection_IsClosedBeforeItsProofIsTooOld(t *testing.T) {
	for name, use := range streams {
		for _, old := range []time.Duration{0, use.age - proofLead, use.age - 10*time.Millisecond} { // the last: another check left it
			for _, writes := range []bool{false, true} {
				t.Run(name+" "+old.String()+map[bool]string{true: " writes", false: " reads"}[writes], func(t *testing.T) {
					inBubble(t, func(w *world, _ *Lease, a *Attempt) {
						proof := time.Now()
						time.Sleep(old)
						silentGateway(w)
						c := watch(a, use)
						if writes {
							go func() { _, _ = c.conn.Write([]byte("x")) }()
						}
						<-c.ended
						if age := c.at.Sub(proof); age > use.age || age < min(use.age-proofCut, old) {
							t.Fatalf("closed at a proof age of %s", age)
						}
						if len(c.sent) > 0 && c.sent[0].Sub(proof) > use.age-proofLead || writes && old == 0 && len(c.sent) != 1 {
							t.Fatal("sent", c.sent, "after a proof of", proof)
						}
						if !errors.Is(a.Failure(), errNotRenewed) {
							t.Fatal(a.Failure())
						}
						_ = c.conn.Close()
					})
				})
			}
		}
	}
}

// With a gateway that answers, however slowly it does on Windows, a connection stays
// open, and its proof stays young. The time of the check goes on.
func TestOpenConnection_StaysOpenWhileTheGatewayAnswers(t *testing.T) {
	for name, use := range streams {
		t.Run(name, func(t *testing.T) {
			inBubble(t, func(w *world, _ *Lease, a *Attempt) {
				w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(600 * time.Millisecond) } })
				time.Sleep(use.age - proofLead)
				b, began := a.Binding(), a.Now()
				c := watch(a, use)
				for range 600 {
					time.Sleep(100 * time.Millisecond)
					if age := b.ProofAge(); age > use.age-time.Second {
						t.Fatal("a proof age of", age)
					}
				}
				select {
				case <-c.ended:
					t.Fatal("closed", a.Failure())
				default:
				}
				if took := a.Now().Sub(began); took != time.Minute || a.Failure() != nil {
					t.Fatal(took, a.Failure())
				}
				if n, most := w.proveCalls(4), int(time.Minute/(use.age-proofLead))+2; n > most {
					t.Fatalf("%d proofs", n)
				}
				_ = c.conn.Close()
				<-c.ended
				before := w.proveCalls(4)
				time.Sleep(time.Minute)
				if w.proveCalls(4) != before {
					t.Fatal("the watch goes on after the close")
				}
			})
		})
	}
}

// A report closes the connection at once. That is not the gateway's silence: the check
// is repeated.
func TestOpenConnection_AReportIsNoFailure(t *testing.T) {
	inBubble(t, func(w *world, _ *Lease, a *Attempt) {
		c := watch(a, streams["http"])
		time.Sleep(4 * time.Second)
		silentGateway(w)
		reported := time.Now()
		w.fire(t)
		<-c.ended
		if !c.at.Equal(reported) {
			t.Fatal(c.at.Sub(reported))
		}
		time.Sleep(4500 * time.Millisecond) // the proof would be too old now
		if !a.Disturbed() || a.Failure() != nil {
			t.Fatal(a.Disturbed(), a.Failure())
		}
		_ = c.conn.Close()
	})
}

// A lost first try of a proof must not hide how old the last good one is.
func TestProofAge_CountsFromTheLastGoodProof(t *testing.T) {
	inBubble(t, func(w *world, l *Lease, a *Attempt) {
		time.Sleep(4 * time.Second)
		silentGateway(w)
		go func() { _ = l.Confirm(context.Background(), false) }()
		time.Sleep(ProveTimeout + time.Second) // in the second try
		if age := a.Binding().ProofAge(); age != 8*time.Second {
			t.Fatal(age)
		}
	})
	if age := (&Session{}).provenAge(); age < time.Hour {
		t.Fatal(age)
	}
	b := loopbackBinding(t)
	b.ProofAge = nil
	cut := make(chan error, 1)
	defer b.keepProven(t.Context(), time.Hour, func(err error) { cut <- err })()
	if err := <-cut; !errors.Is(err, errNoProof) {
		t.Fatal(err)
	}
}

// When the answer takes longer than the proof may be old, another try does not help.
func TestAwaitProof_AGatewayTooSlowForCredentials(t *testing.T) {
	slow := func(w *world) {
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(2500 * time.Millisecond) } })
	}
	inBubble(t, func(w *world, l *Lease, a *Attempt) {
		slow(w)
		time.Sleep(CredentialDatagramAge + time.Second)
		b := a.Binding()
		if err := b.AwaitProof(a.Context(), CredentialDatagramAge); !errors.Is(err, errGatewaySlow) || !errors.Is(err, ErrNetworkChanged) || !errors.Is(a.Failure(), errGatewaySlow) {
			t.Fatal(err, a.Failure())
		}
		if w.proveCalls(4) != 2 || l.Context().Err() != nil {
			t.Fatal("other checks can go on", w.proveCalls(4), l.Context().Err())
		}
		if err := l.Confirm(context.Background(), false); err != nil {
			t.Fatal(err)
		}
	})
	// A scan has the session to itself. It must not go on without its SNMP pass.
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		slow(w)
		time.Sleep(CredentialDatagramAge + time.Second)
		b := s.Binding()
		if err := b.AwaitProof(t.Context(), CredentialDatagramAge); !errors.Is(err, errGatewaySlow) || !errors.Is(context.Cause(s.Context()), errGatewaySlow) {
			t.Fatal(err, context.Cause(s.Context()))
		}
		s.Close()
	})
}

func TestAttempt_ReadsTheNameServersOnceMore(t *testing.T) {
	old, other := nameservers{servers: addresses("192.168.1.1:53", "192.168.1.2:53"), own: true}, nameservers{servers: addresses("192.168.1.9:53"), own: true}
	type read struct {
		found nameservers
		hangs bool
	}
	for name, c := range map[string]struct {
		read  read
		moved bool
		next  nameservers
	}{
		"the same":           {read{found: old}, false, old},
		"in another order":   {read{found: nameservers{servers: addresses("192.168.1.2:53", "192.168.1.1:53"), own: true}}, false, old},
		"others":             {read{found: other}, true, other},
		"no longer its own":  {read{found: nameservers{servers: old.servers}}, true, nameservers{servers: old.servers}},
		"none, or no answer": {read{}, true, old},
		"it hangs":           {read{hangs: true}, false, old},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ethernet(t)
				var mu sync.Mutex
				reads, now := 0, read{found: old}
				readNameservers = func(context.Context, uint32) nameservers {
					mu.Lock()
					reads++
					r := now
					mu.Unlock()
					if r.hangs {
						time.Sleep(time.Minute)
					}
					return r.found
				}
				l := acquire(t)
				a := attempt(t, l)
				mu.Lock()
				now = c.read
				mu.Unlock()
				if moved, err := a.NameserversMoved(); moved || err != nil || reads != 1 {
					t.Fatal("it asked none", moved, err, reads)
				}
				if servers, own := a.Nameservers(); !slices.Equal(servers, old.servers) || !own {
					t.Fatal(servers, own)
				}
				a.End()
				if moved, err := a.NameserversMoved(); moved != c.moved || c.read.hangs != errors.Is(err, ErrNetworkChanged) || l.Context().Err() != nil {
					t.Fatal(moved, err, l.Context().Err())
				}
				next := attempt(t, l)
				if servers, own := next.Nameservers(); !(nameservers{servers: servers, own: own}).equal(c.next) || !slices.Equal(next.Binding().Nameservers, servers) {
					t.Fatal(servers, own)
				}
				next.End()
				l.Release()
				time.Sleep(time.Minute)
				synctest.Wait()
			})
		})
	}
}

// Checks that fail at once share a read, but not one that began before they failed.
func TestAttempt_ChecksThatFailAtOnceShareARead(t *testing.T) {
	inBubble(t, func(w *world, l *Lease, _ *Attempt) {
		var mu sync.Mutex
		reads := 0
		readNameservers = func(context.Context, uint32) nameservers {
			mu.Lock()
			reads++
			mu.Unlock()
			time.Sleep(time.Second)
			return nameservers{}
		}
		var wg sync.WaitGroup
		for range 20 {
			a := attempt(t, l)
			a.Nameservers()
			wg.Go(func() {
				if _, err := a.NameserversMoved(); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		if reads != 2 {
			t.Fatal(reads)
		}
	})
}

// Also when the proof of the session does not end.
func TestAcquire_TheWaitOnASessionHasALimit(t *testing.T) {
	inBubble(t, func(w *world, l *Lease, _ *Attempt) {
		time.Sleep(ProbeProofAge + time.Second)
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(time.Minute) } })
		began := time.Now()
		if _, err := Acquire(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, errStartTooLong) || time.Since(began) != joinLimit {
			t.Fatal(err, time.Since(began))
		}
	})
}

// The text of a session that is not over has no broken part.
func TestSession_LostWithoutACause(t *testing.T) {
	ethernet(t)
	s := begin(t)
	if err := s.lost(); err != ErrNetworkChanged {
		t.Fatal(err)
	}
}
