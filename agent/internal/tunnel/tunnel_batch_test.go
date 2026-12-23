package tunnel

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"math/rand"
	"net"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// relay records what a session hands on. Its send can be made slow or be held.
type relay struct {
	mu     sync.Mutex
	pieces [][]byte
	at     []time.Time
	hold   chan struct{} // when set, a send waits for it, or for the tunnel's end
	inSend chan struct{} // when set, gets a value as a send starts
	delay  time.Duration
	closed chan error
	after  int // pieces that came after onClose
	over   bool
}

func (r *relay) onData(_ string, data []byte, closed <-chan struct{}) {
	if r.inSend != nil {
		select {
		case r.inSend <- struct{}{}:
		default:
		}
	}
	if r.hold != nil {
		select {
		case <-r.hold:
		case <-closed:
			return
		}
	}
	if r.delay > 0 {
		time.Sleep(r.delay)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.over {
		r.after++
	}
	r.pieces = append(r.pieces, data)
	r.at = append(r.at, time.Now())
}

func (r *relay) onClose(_ string, err error) {
	r.mu.Lock()
	r.over = true
	r.mu.Unlock()
	r.closed <- err
}

func (r *relay) all() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	return bytes.Join(r.pieces, nil)
}

func (r *relay) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.pieces)
}

func (r *relay) awaitClose(t *testing.T) error {
	t.Helper()
	select {
	case err := <-r.closed:
		return err
	case <-time.After(20 * time.Second):
		t.Fatal("onClose was not called")
		return nil
	}
}

// startRelay runs a session on a pipe: one write of the target is one read.
func startRelay(t *testing.T, r *relay) (*Session, net.Conn) {
	t.Helper()
	r.closed = make(chan error, 2)
	s, target := newPipeSession(t, time.Second)
	s.onData, s.onClose = r.onData, r.onClose
	s.start()
	return s, target
}

func mustWrite(t *testing.T, conn net.Conn, data []byte) {
	t.Helper()
	if _, err := conn.Write(data); err != nil {
		t.Fatalf("target write: %v", err)
	}
}

func randomBytes(n int) []byte {
	data := make([]byte, n)
	rand.New(rand.NewSource(1)).Read(data)
	return data
}

// awaitNoSessionGoroutines fails if a goroutine of a session is left behind.
func awaitNoSessionGoroutines(t *testing.T) {
	t.Helper()
	var stacks string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		buf := make([]byte, 1<<20)
		stacks = string(buf[:runtime.Stack(buf, true)])
		if !strings.Contains(stacks, "tunnel.(*Session).readLoop") && !strings.Contains(stacks, "tunnel.(*Session).sendLoop") {
			return
		}
	}
	t.Fatalf("a goroutine of the session is left:\n%s", stacks)
}

func TestManySmallPiecesGoOutAsFew(t *testing.T) {
	r := &relay{}
	_, target := startRelay(t, r)
	want := randomBytes(1000 * 40)
	for i := 0; i < len(want); i += 40 {
		mustWrite(t, target, want[i:i+40])
	}
	_ = target.Close()
	if err := r.awaitClose(t); err != nil {
		t.Fatalf("close error = %v", err)
	}
	if !bytes.Equal(r.all(), want) {
		t.Fatalf("got %d bytes, want the %d sent, in order", len(r.all()), len(want))
	}
	t.Logf("messages for 1,000 pieces of 40 bytes: %d", r.count())
	if r.count() > 50 {
		t.Fatalf("%d messages for 1,000 pieces, want few", r.count())
	}
}

func TestSlowSingleBytesAreNotHeldBack(t *testing.T) {
	r := &relay{}
	_, target := startRelay(t, r)
	const n = 20
	var sent []time.Time
	for i := range n {
		sent = append(sent, time.Now())
		mustWrite(t, target, []byte{byte(i)})
		for deadline := time.Now().Add(2 * time.Second); r.count() <= i; time.Sleep(100 * time.Microsecond) {
			if time.Now().After(deadline) {
				t.Fatalf("byte %d did not go out by itself", i)
			}
		}
	}
	// Half of them within the wait and some room for the scheduler: a busy test
	// machine can hold up single ones.
	inTime := 0
	for i := range sent {
		if r.at[i].Sub(sent[i]) < gatherFor+10*time.Millisecond {
			inTime++
		}
	}
	if inTime < n/2 {
		t.Fatalf("%d of %d bytes went out in time", inTime, n)
	}
}

func TestEnoughDataGoesOutWithoutWaiting(t *testing.T) {
	b := newPieceBuffer()
	stop := make(chan struct{})
	b.add(make([]byte, sendAtOnce), stop)
	b.gatherFor = time.Hour
	got := make(chan int, 1)
	go func() { got <- len(b.next(stop)) }()
	select {
	case n := <-got:
		if n != sendAtOnce {
			t.Fatalf("piece of %d bytes, want %d", n, sendAtOnce)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a full piece waited for more")
	}
}

func TestNothingGoesOutAfterTheTunnelWasClosed(t *testing.T) {
	b := newPieceBuffer()
	stop := make(chan struct{})
	b.add(make([]byte, sendAtOnce), stop)
	close(stop)
	if piece := b.next(stop); piece != nil {
		t.Fatalf("a piece of %d bytes after the close", len(piece))
	}
}

func TestTheFirstByteWaitsForMore(t *testing.T) {
	b := newPieceBuffer()
	stop := make(chan struct{})
	start := time.Now()
	b.add([]byte{1}, stop)
	if piece := b.next(stop); len(piece) != 1 {
		t.Fatalf("piece of %d bytes, want 1", len(piece))
	}
	if waited := time.Since(start); waited < gatherFor {
		t.Fatalf("the piece went out after %v, want at least %v", waited, gatherFor)
	}
}

// The wait counts from the first byte: data that keeps trickling in does not put
// it off.
func TestTricklingDataDoesNotPutOffThePiece(t *testing.T) {
	b := newPieceBuffer()
	stop := make(chan struct{})
	defer close(stop)
	b.add([]byte{1}, stop)
	first := b.since
	time.Sleep(time.Millisecond)
	b.add([]byte{1}, stop)
	if !b.since.Equal(first) {
		t.Fatal("the second byte started the wait anew")
	}
	got := make(chan int, 1)
	go func() { got <- len(b.next(stop)) }()
	for start := time.Now(); time.Since(start) < 5*time.Second; time.Sleep(500 * time.Microsecond) {
		b.add([]byte{1}, stop)
		select {
		case n := <-got:
			if n >= sendAtOnce {
				t.Fatalf("the piece waited until it was full: %d bytes", n)
			}
			return
		default:
		}
	}
	t.Fatal("no piece while data trickled in")
}

func TestLargeStreamWithASlowSenderIsBoundedAndWhole(t *testing.T) {
	const total = 50 << 20
	r := &relay{closed: make(chan error, 2)}
	s, target := newPipeSession(t, time.Second)
	got, want := sha256.New(), sha256.New()
	var handedOn, mostHeld int64
	messages, largest := 0, 0
	s.onClose = r.onClose
	s.onData = func(_ string, data []byte, _ <-chan struct{}) {
		time.Sleep(200 * time.Microsecond)
		mostHeld = max(mostHeld, s.BytesRecv()-handedOn)
		handedOn += int64(len(data))
		got.Write(data)
		messages++
		largest = max(largest, len(data))
	}
	s.start()

	// Pieces of many sizes, as a screen gives them: mostly small ones.
	source := rand.New(rand.NewSource(2))
	data := randomBytes(64 << 10)
	reads := 0
	for left := total; left > 0; {
		n := min(left, 1+source.Intn(4096))
		if source.Intn(10) == 0 {
			n = min(left, 1+source.Intn(readBufSize))
		}
		mustWrite(t, target, data[:n])
		want.Write(data[:n])
		left -= n
		reads++
	}
	_ = target.Close()
	if err := r.awaitClose(t); err != nil {
		t.Fatalf("close error = %v", err)
	}
	if handedOn != total || !bytes.Equal(got.Sum(nil), want.Sum(nil)) {
		t.Fatalf("%d of %d bytes handed on, or not the same ones", handedOn, total)
	}
	t.Logf("50 MB in %d reads: %d messages, largest %d bytes, at most %d bytes held", reads, messages, largest, mostHeld)
	if limit := int64(maxGathered + readBufSize + maxPiece); mostHeld > limit {
		t.Fatalf("%d bytes held, want at most %d", mostHeld, limit)
	}
	if largest > maxPiece {
		t.Fatalf("a message of %d bytes, want at most %d", largest, maxPiece)
	}
	if messages > reads/10 {
		t.Fatalf("%d messages for %d reads, want far fewer", messages, reads)
	}
}

func TestLastBytesArriveBeforeTheClose(t *testing.T) {
	for i := range 50 {
		r := &relay{delay: time.Millisecond}
		_, target := startRelay(t, r)
		want := randomBytes(3000 + i)
		mustWrite(t, target, want[:1000])
		mustWrite(t, target, want[1000:])
		_ = target.Close()
		if err := r.awaitClose(t); err != nil {
			t.Fatalf("close error = %v", err)
		}
		time.Sleep(time.Millisecond)
		if !bytes.Equal(r.all(), want) || r.after != 0 {
			t.Fatalf("round %d: %d of %d bytes, %d pieces after the close", i, len(r.all()), len(want), r.after)
		}
	}
	awaitNoSessionGoroutines(t)
}

func TestCloseEndsASendThatHangs(t *testing.T) {
	r := &relay{hold: make(chan struct{}), inSend: make(chan struct{}, 1)}
	s, target := startRelay(t, r)
	go func() {
		// More than the session may hold, so that its reader waits as well.
		_, _ = target.Write(make([]byte, 3*maxGathered))
	}()
	<-r.inSend
	for deadline := time.Now().Add(5 * time.Second); s.BytesRecv() < maxGathered; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("only %d bytes read while the send hangs", s.BytesRecv())
		}
	}
	time.Sleep(50 * time.Millisecond) // the target has more, and would give it
	if held, limit := s.BytesRecv(), int64(maxGathered+maxPiece+readBufSize); held > limit {
		t.Fatalf("%d bytes read while the send hangs, want at most %d", held, limit)
	}
	s.Close()
	_ = r.awaitClose(t)
	awaitNoSessionGoroutines(t)
	if r.count() != 0 {
		t.Fatalf("%d pieces went out after the tunnel was closed", r.count())
	}
	select {
	case <-r.closed:
		t.Fatal("onClose was called twice")
	case <-time.After(20 * time.Millisecond):
	}
}

// brokenConn fails its reads once its peer has closed.
type brokenConn struct {
	net.Conn
	err error
}

func (c *brokenConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if err != nil {
		err = c.err
	}
	return n, err
}

func TestTheCauseOfTheEndIsReportedAfterTheData(t *testing.T) {
	broke, timedOut := errors.New("the target broke"), errors.New("a write timed out")
	for name, tc := range map[string]struct{ recorded, want error }{
		"the read error":               {nil, broke},
		"a recorded reason goes first": {timedOut, timedOut},
	} {
		t.Run(name, func(t *testing.T) {
			r := &relay{closed: make(chan error, 2)}
			s, target := newPipeSession(t, time.Second)
			s.conn = &brokenConn{Conn: s.conn, err: broke}
			s.onData, s.onClose = r.onData, r.onClose
			if tc.recorded != nil {
				s.closeReason.Store(tc.recorded)
			}
			s.start()
			mustWrite(t, target, []byte("last words"))
			_ = target.Close()
			if err := r.awaitClose(t); !errors.Is(err, tc.want) {
				t.Fatalf("close error = %v, want %v", err, tc.want)
			}
			if string(r.all()) != "last words" {
				t.Fatalf("got %q", r.all())
			}
		})
	}
}
