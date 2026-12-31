package tunnel

import (
	"bytes"
	"errors"
	"net"
	"testing"
	"time"
)

// scriptedConn answers reads with a function.
type scriptedConn struct {
	net.Conn
	read func(p []byte) (int, error)
}

func (c *scriptedConn) Read(p []byte) (int, error) { return c.read(p) }

// startScripted runs a session whose reads are answered by read.
func startScripted(t *testing.T, r *relay, read func(p []byte) (int, error)) *Session {
	t.Helper()
	r.closed = make(chan error, 2)
	s, _ := newPipeSession(t, time.Second)
	s.conn = &scriptedConn{Conn: s.conn, read: read}
	s.onData, s.onClose = r.onData, r.onClose
	s.start()
	return s
}

func TestAnIdleTunnelReportsThatItsTargetClosed(t *testing.T) {
	r := &relay{}
	_, target := startRelay(t, r)
	time.Sleep(50 * time.Millisecond) // the sender waits for the first data by now
	_ = target.Close()
	if err := r.awaitClose(t); err != nil {
		t.Fatalf("close error = %v", err)
	}
	if r.count() != 0 {
		t.Fatalf("%d pieces of a tunnel without data", r.count())
	}
}

func TestDataThatComesWithTheReadErrorGoesOut(t *testing.T) {
	broke := errors.New("the target broke")
	r := &relay{}
	startScripted(t, r, func(p []byte) (int, error) { return copy(p, "last words"), broke })
	if err := r.awaitClose(t); !errors.Is(err, broke) {
		t.Fatalf("close error = %v, want %v", err, broke)
	}
	if string(r.all()) != "last words" {
		t.Fatalf("got %q", r.all())
	}
}

func TestTheReportOfTheEndWaitsForTheReadToEnd(t *testing.T) {
	broke := errors.New("the target broke")
	reading, readEnds := make(chan struct{}), make(chan struct{})
	r := &relay{}
	s := startScripted(t, r, func([]byte) (int, error) { close(reading); <-readEnds; return 0, broke })
	<-reading
	s.Close()
	select {
	case err := <-r.closed:
		t.Fatalf("reported %v while the read still ran", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(readEnds)
	if err := r.awaitClose(t); !errors.Is(err, broke) {
		t.Fatalf("close error = %v, want %v", err, broke)
	}
}

func TestAQuietTunnelKeepsNoLargeBuffer(t *testing.T) {
	b, stop := newPieceBuffer(), make(chan struct{})
	want := randomBytes(3*sendAtOnce + 100)
	b.add(want, stop)
	b.end()
	var got []byte
	for piece := b.next(stop); piece != nil; piece = b.next(stop) {
		got = append(got, piece...)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("got %d bytes, want %d", len(got), len(want))
	}
	if cap(b.data) > sendAtOnce {
		t.Fatalf("an empty buffer holds %d bytes", cap(b.data))
	}
}

func TestAPanicEndsTheTunnel(t *testing.T) {
	t.Run("in the reader", func(t *testing.T) {
		r := &relay{}
		reads := 0
		startScripted(t, r, func(p []byte) (int, error) {
			if reads++; reads > 1 {
				panic("the read broke")
			}
			return copy(p, "before"), nil
		})
		if err := r.awaitClose(t); !errors.Is(err, errRelayPanicked) {
			t.Fatalf("close error = %v, want %v", err, errRelayPanicked)
		}
		if string(r.all()) != "before" {
			t.Fatalf("got %q", r.all())
		}
		awaitNoSessionGoroutines(t)
	})
	t.Run("in the sender", func(t *testing.T) {
		r := &relay{closed: make(chan error, 2)}
		s, target := newPipeSession(t, time.Second)
		s.onData, s.onClose = func(string, []byte, <-chan struct{}) { panic("the send broke") }, r.onClose
		s.start()
		mustWrite(t, target, []byte("x"))
		if err := r.awaitClose(t); !errors.Is(err, errRelayPanicked) {
			t.Fatalf("close error = %v, want %v", err, errRelayPanicked)
		}
		if s.Write([]byte("x")) == nil {
			t.Fatal("the tunnel is still open")
		}
		awaitNoSessionGoroutines(t)
	})
}
