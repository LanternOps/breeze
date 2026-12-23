package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func attempt(t *testing.T, l *Lease) *Attempt {
	t.Helper()
	a, err := l.Attempt()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.End)
	return a
}

func TestAttempt_AReportDisturbsIt(t *testing.T) {
	w := ethernet(t)
	l := acquire(t)
	first := attempt(t, l)
	if first.Disturbed() {
		t.Fatal("disturbed by nothing")
	}
	w.fire(t)
	if !first.Disturbed() {
		t.Fatal("the report did not disturb it")
	}
	// The next one begins after another proof, and that report is not its own.
	next := attempt(t, l)
	if next.Disturbed() || w.proveCalls(4) != 2 || !first.Disturbed() {
		t.Fatal(next.Disturbed(), w.proveCalls(4), first.Disturbed())
	}
}

// A proof that was due for its age is no disturbance, and its time is not the
// probe's.
func TestAttempt_TheClockStandsStillWhileAProbeIsHeld(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		a := attempt(t, l)
		began := a.Now()
		ctx, cancel := a.WithTimeout(8 * time.Second)
		defer cancel()
		time.Sleep(6 * time.Second)
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(2500 * time.Millisecond) } })
		if err := a.Binding().AwaitProof(ctx, CredentialProofAge); err != nil || w.proveCalls(4) != 2 {
			t.Fatal(err, w.proveCalls(4))
		}
		if took := a.Now().Sub(began); took != 6*time.Second || a.Disturbed() {
			t.Fatal(took, a.Disturbed())
		}
		time.Sleep(1900 * time.Millisecond)
		if ctx.Err() != nil {
			t.Fatal("the time the guard took counted")
		}
		time.Sleep(200 * time.Millisecond)
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) || !errors.Is(context.Cause(ctx), context.DeadlineExceeded) || a.Context().Err() != nil {
			t.Fatal(ctx.Err(), context.Cause(ctx), a.Context().Err())
		}
		a.End()
		l.Release()
	})
}

// On a network that keeps reporting changes a check still has an end, and it is not
// the target's fault.
func TestAttempt_IsNotHeldForEver(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		a := attempt(t, l)
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(2900 * time.Millisecond) } })
		began := time.Now()
		var err error
		for err == nil && time.Since(began) < 5*time.Minute {
			w.fire(t)
			err = a.Binding().AwaitProof(a.Context(), ProbeProofAge)
			time.Sleep(100 * time.Millisecond)
		}
		if took := time.Since(began); !errors.Is(err, ErrNetworkChanged) || !errors.Is(a.Failure(), errHeldTooLong) || a.Context().Err() == nil || took > holdAllowance+2*time.Second {
			t.Fatal(err, a.Failure(), took)
		}
		if l.Context().Err() != nil {
			t.Fatal("the lease ended with it")
		}
		a.End()
		l.Release()
		time.Sleep(ProveTimeout) // the proof under way ends
	})
}

func TestAttempt_EndsWithItsLeaseAndNotTheOtherWayRound(t *testing.T) {
	w := ethernet(t)
	l := acquire(t)
	a, other := attempt(t, l), attempt(t, l)
	a.End()
	b := a.Binding()
	if b.MaySend("probe") || b.AwaitProof(context.Background(), time.Hour) == nil {
		t.Fatal("an attempt that ended sends")
	}
	if l.Context().Err() != nil || other.Context().Err() != nil {
		t.Fatal("it ended more than itself")
	}
	w.apply(dropIndex(4))
	w.fire(t)
	<-other.Context().Done()
	if !errors.Is(context.Cause(other.Context()), ErrNetworkChanged) {
		t.Fatal(context.Cause(other.Context()))
	}
	if _, err := l.Attempt(); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

// A socket that cannot be bound is the guard's failure, not the target's.
func TestAttempt_ASocketThatCannotBeBoundIsAFailure(t *testing.T) {
	ethernet(t)
	l := acquire(t)
	for name, broken := range map[string]func(*Binding){
		"no index": func(b *Binding) { b.InterfaceIndex = 0 },
		// Elsewhere the system takes any index, or refuses it in another way.
		"no such interface": func(b *Binding) { b.InterfaceIndex = 0x7fffff },
	} {
		t.Run(name, func(t *testing.T) {
			a := attempt(t, l)
			b := a.Binding()
			broken(&b)
			hook := b.Control()
			conn, err := (&net.Dialer{Control: hook}).Dial("udp4", "127.0.0.1:9")
			if err == nil {
				_ = conn.Close()
				t.Skip("the system took it")
			}
			if a.Failure() == nil || a.Context().Err() == nil {
				t.Fatal(err, a.Failure())
			}
		})
	}
}

// opened is a connection through a binding of its own to a listener that never
// answers, and what the listener got.
func opened(t *testing.T, b Binding, dial func(address string) (net.Conn, error)) (net.Conn, <-chan int) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	conn, err := dial(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	got := make(chan int, 1)
	go func() {
		defer func() { _ = peer.Close() }()
		buf, n := make([]byte, 512), 0
		for {
			m, err := peer.Read(buf)
			if n += m; err != nil {
				got <- n
				return
			}
		}
	}()
	return conn, got
}

// The system repeats what the other side has not acknowledged.
func TestDialTCP_AReportClosesAnOpenConnection(t *testing.T) {
	current := newAlarm()
	b := loopbackBinding(t)
	b.Reported = func() (bool, context.Context) { return false, current.ctx }
	conn, _ := opened(t, b, func(address string) (net.Conn, error) { return b.DialTCP(t.Context(), address, 5*time.Second) })
	time.AfterFunc(50*time.Millisecond, current.ring)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	began := time.Now()
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, net.ErrClosed) || time.Since(began) > 5*time.Second {
		t.Fatal(err, time.Since(began))
	}
	if _ = conn.Close(); conn.(*gatedTCP).stop() || conn.(*gatedTCP).forget() {
		t.Fatal("something still knew the connection")
	}
}

func TestDialTCP_TheConnectionEndsWithItsContext(t *testing.T) {
	b := loopbackBinding(t)
	ctx, cancel := context.WithCancel(t.Context())
	conn, _ := opened(t, b, func(address string) (net.Conn, error) { return b.DialTCP(ctx, address, 5*time.Second) })
	cancel()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
}

// Each write asks for the proof its content needs, and then looks once more.
func TestDialRequest_EveryWriteAsksForACredentialProof(t *testing.T) {
	b := loopbackBinding(t)
	var asked []time.Duration
	held := false
	b.Reported = func() (bool, context.Context) { return held, context.Background() }
	b.Proven = func(_ context.Context, maxAge time.Duration) error {
		asked = append(asked, maxAge)
		held = false
		return nil
	}
	conn, got := opened(t, b, func(address string) (net.Conn, error) { return b.DialRequest(t.Context(), address, 5*time.Second) })
	if len(asked) != 1 || asked[0] != CredentialProofAge {
		t.Fatal("connect", asked)
	}
	held = true
	if _, err := conn.Write([]byte("one")); err != nil || len(asked) != 2 || asked[1] != CredentialProofAge {
		t.Fatal(err, asked)
	}
	b.Proven = nil
	conn.(*gatedTCP).b.Proven = func(context.Context, time.Duration) error { return ErrNetworkChanged }
	if n, err := conn.Write([]byte("two")); n != 0 || !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(n, err)
	}
	_ = conn.Close()
	if n := <-got; n > len("one") {
		t.Fatalf("%d bytes arrived", n)
	}
}

// net/http writes in a goroutine of its own: a panic there would end the agent.
func TestDialTCP_APanicInTheGuardIsAnError(t *testing.T) {
	b := loopbackBinding(t)
	var calls, failed atomic.Int32
	b.failed = func(err error) {
		if errors.Is(err, errPanicked) {
			failed.Add(1)
		}
	}
	b.Proven = func(context.Context, time.Duration) error {
		if calls.Add(1) > 1 {
			panic("s3cret")
		}
		return nil
	}
	conn, _ := opened(t, b, func(address string) (net.Conn, error) { return b.DialTCP(t.Context(), address, 5*time.Second) })
	if _, err := conn.Write([]byte("x")); !errors.Is(err, errPanicked) || failed.Load() != 1 {
		t.Fatal(err, failed.Load())
	}
	if conn, err := b.DialTCP(t.Context(), "127.0.0.1:9", time.Second); conn != nil || !errors.Is(err, errPanicked) {
		t.Fatal(conn, err)
	}
	b.Nameservers = []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:9")}
	if _, err := b.LookupResolver(t.Context(), b.Nameservers).LookupHost(t.Context(), "desktop-01.example."); err == nil || !strings.Contains(err.Error(), errPanicked.Error()) {
		t.Fatal(err)
	}
}

// The resolver gives each exchange a time of its own. What the guard holds back is
// no answer that came late.
func TestLookupResolver_AHoldIsNotTheServersTime(t *testing.T) {
	srv := startDNSStub(t, "DESKTOP-01.")
	b := loopbackBinding(t)
	b.Nameservers = []netip.AddrPort{srv.AddrPort()}
	var holds atomic.Int32
	b.Proven = func(context.Context, time.Duration) error {
		if holds.Add(1) <= 2 { // the dial, and the write
			time.Sleep(150 * time.Millisecond)
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	conn, err := b.LookupResolver(t.Context(), b.Nameservers).Dial(ctx, "udp", "203.0.113.20:53")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	end, _ := ctx.Deadline()
	_ = conn.SetDeadline(end)
	if _, err := conn.Write([]byte("question")); err != nil {
		t.Fatal(err)
	}
	if got := conn.(*gatedUDP).held; got < 300*time.Millisecond || got > 3*time.Second {
		t.Fatal(got)
	}
	// The whole lookup takes one question.
	holds.Store(0)
	if names, err := b.LookupResolver(t.Context(), b.Nameservers).LookupAddr(t.Context(), "192.168.1.20"); err != nil || len(names) != 1 || srv.queries.Load() != 1 {
		t.Fatal(names, err, srv.queries.Load())
	}
}

// The lookup's own context ends one that waits for an answer.
func TestLookupResolver_EndsWithTheLookup(t *testing.T) {
	silent, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	b := loopbackBinding(t)
	ctx, cancel := context.WithCancel(t.Context())
	conn, err := b.LookupResolver(ctx, []netip.AddrPort{silent.LocalAddr().(*net.UDPAddr).AddrPort()}).Dial(t.Context(), "udp", "203.0.113.20:53")
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
}
