package netguard

import (
	"context"
	"net/netip"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fullListener is a port that does not answer: its queue is full, so the system
// drops every SYN.
func fullListener(t *testing.T) string {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(fd) })
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Listen(fd, 0); err != nil {
		t.Fatal(err)
	}
	sa, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	addr := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(sa.(*syscall.SockaddrInet4).Port)).String()
	for range 8 {
		conn, err := loopbackBinding(t).DialTCP(t.Context(), addr, 100*time.Millisecond)
		if err != nil {
			return addr
		}
		t.Cleanup(func() { _ = conn.Close() })
	}
	t.Skip("the queue does not fill up")
	return ""
}

// A connect that waits is closed by a report, and tried again after the next
// proof for the time that is left.
func TestDialTCP_ReportClosesAConnectThatWaits(t *testing.T) {
	addr := fullListener(t)
	b := loopbackBinding(t)
	var proofs, sent atomic.Int32
	current := newAlarm()
	b.Reported = func() (bool, context.Context) { return false, current.ctx }
	b.Proven = func(context.Context, time.Duration) error {
		if proofs.Add(1) > 1 { // after the report
			current = newAlarm()
		}
		return nil
	}
	b.Sending = func(string) {
		if sent.Add(1) == 1 {
			ring := current.ring
			time.AfterFunc(200*time.Millisecond, ring)
		}
	}
	began := time.Now()
	conn, err := b.DialTCP(t.Context(), addr, 600*time.Millisecond)
	if err == nil {
		_ = conn.Close()
		t.Fatal("connected")
	}
	if took := time.Since(began); sent.Load() != 2 || proofs.Load() != 2 || took < 550*time.Millisecond || took > 3*time.Second {
		t.Fatal(sent.Load(), proofs.Load(), took)
	}
	// The whole session: the report ends the first socket at once.
	w := ethernet(t)
	s := begin(t)
	bound := s.binding
	bound.InterfaceName, bound.InterfaceIndex, bound.SourceAddress = b.InterfaceName, b.InterfaceIndex, b.SourceAddress
	closed := make(chan time.Duration, 1)
	go func() {
		from := time.Now()
		_, _ = bound.dialUntilReport(context.Background(), "tcp", addr, time.Minute)
		closed <- time.Since(from)
	}()
	time.Sleep(50 * time.Millisecond)
	w.fire(t)
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the connect goes on after the report")
	}
}
