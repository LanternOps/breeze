package snmppoll

import (
	"context"
	"errors"
	"net"
	"reflect"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gosnmp/gosnmp"
)

// udpSink never answers; it records where datagrams came from.
type udpSink struct {
	conn    *net.UDPConn
	sources chan *net.UDPAddr
}

func newUDPSink(t *testing.T) *udpSink {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	s := &udpSink{conn: conn, sources: make(chan *net.UDPAddr, 64)}
	go func() {
		buf := make([]byte, 2048)
		for {
			_, src, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			select {
			case s.sources <- src:
			default:
			}
		}
	}()
	t.Cleanup(func() { _ = conn.Close() })
	return s
}

func (s *udpSink) port() uint16 { return uint16(s.conn.LocalAddr().(*net.UDPAddr).Port) }

func (s *udpSink) firstSource(t *testing.T) *net.UDPAddr {
	t.Helper()
	select {
	case src := <-s.sources:
		return src
	case <-time.After(5 * time.Second):
		t.Fatal("no datagram arrived")
		return nil
	}
}

func TestNewClient_AppliesLocalAddrAndControl(t *testing.T) {
	sink := newUDPSink(t)
	var nets []string
	// 127.0.0.2 would do as well on Linux only; the default source of a dial to
	// 127.0.0.1 is 127.0.0.1, so the local port proves LocalAddr was applied.
	free, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	local := free.LocalAddr().(*net.UDPAddr)
	_ = free.Close()
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: sink.port(), Version: Version2c, Auth: SNMPAuth{Community: "fixture"},
		Timeout: 100 * time.Millisecond, LocalAddr: local.String(), Context: context.Background(),
		Control: func(n, _ string, _ syscall.RawConn) error { nets = append(nets, n); return nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Get("1.3.6.1.2.1.1.5.0")
	if src := sink.firstSource(t); src.String() != local.String() {
		t.Fatalf("source = %s, want %s", src, local)
	}
	if !reflect.DeepEqual(nets, []string{"udp4"}) {
		t.Fatalf("Control calls = %v, want one for udp4", nets)
	}
	if c.client.UseUnconnectedUDPSocket {
		t.Fatal("gosnmp skips Control on an unconnected socket")
	}
}

func TestNewClient_ControlErrorFailsTheClient(t *testing.T) {
	refused := errors.New("not on this interface")
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: 9, LocalAddr: "127.0.0.1:0",
		Control: func(string, string, syscall.RawConn) error { return refused }})
	if !errors.Is(err, refused) {
		c.Close()
		t.Fatalf("err = %v, want the Control error", err)
	}
}

func TestNewClient_ZeroBindFieldsUnchanged(t *testing.T) {
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: 9})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if c.client.LocalAddr != "" || c.client.Control != nil || c.release != nil {
		t.Fatalf("bind fields set without being asked for: %q", c.client.LocalAddr)
	}
}

// A cancelled context ends a request that is waiting for its answer, not only
// the next one, and nothing more is sent.
func TestNewClient_ContextCancelEndsPendingRequest(t *testing.T) {
	sink := newUDPSink(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: sink.port(), Timeout: time.Minute, Retries: 5, Context: ctx})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	done := make(chan error, 1)
	go func() { _, err := c.Get("1.3.6.1.2.1.1.5.0"); done <- err }()
	sink.firstSource(t)
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a cancelled request returned a value")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the request outlived its context")
	}
	select {
	case <-sink.sources:
		t.Fatal("a retry was sent after the cancel")
	case <-time.After(100 * time.Millisecond):
	}
}

func TestSNMPClient_CloseTwiceIsSafe(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: 9, Context: ctx})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); cancel() }()
	go func() { defer wg.Done(); c.Close() }()
	wg.Wait()
	c.Close()
}

// Close detaches the client from the context: a session that outlives many
// clients does not collect them.
func TestSNMPClient_CloseReleasesTheContext(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: newUDPSink(t).port(), Context: ctx})
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	if c.release() {
		t.Fatal("the hook on the context was still there")
	}
}

// Every packet waits for BeforeSend, the repeats too, and an error keeps it back.
func TestNewClient_BeforeSendGatesEveryPacket(t *testing.T) {
	for name, version := range map[string]SNMPVersion{"v2c": Version2c, "v3": Version3} {
		t.Run(name, func(t *testing.T) {
			sink := newUDPSink(t)
			asked := 0
			var refuse error
			c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: sink.port(), Version: version, Auth: SNMPAuth{Community: "fixture", Username: "fixture", AuthProtocol: gosnmp.SHA, AuthPassphrase: "fixture-pass", PrivProtocol: gosnmp.NoPriv},
				Timeout: 20 * time.Millisecond, Retries: 2, BeforeSend: func() error { asked++; return refuse }})
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			_, _ = c.Get("1.3.6.1.2.1.1.5.0")
			if asked != 3 {
				t.Fatalf("asked %d times for 3 packets", asked)
			}
			for range 3 {
				sink.firstSource(t)
			}
			refuse = errors.New("no")
			if _, err := c.Get("1.3.6.1.2.1.1.5.0"); err == nil {
				t.Fatal("answered")
			}
			select {
			case <-sink.sources:
				t.Fatal("sent although it was refused")
			case <-time.After(30 * time.Millisecond):
			}
		})
	}
}

// The time BeforeSend takes is not taken from the answer.
func TestNewClient_BeforeSendDoesNotShortenTheTimeout(t *testing.T) {
	sink := newUDPSink(t)
	var sentAt time.Time
	c, err := NewClient(SNMPClientConfig{Target: "127.0.0.1", Port: sink.port(), Timeout: 100 * time.Millisecond, Retries: -1,
		BeforeSend: func() error { time.Sleep(150 * time.Millisecond); sentAt = time.Now(); return nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Get("1.3.6.1.2.1.1.5.0")
	sink.firstSource(t)
	if waited := time.Since(sentAt); waited < 90*time.Millisecond {
		t.Fatalf("waited %s for the answer", waited)
	}
}

// writeLog is a connection that notes what is done to it.
type writeLog struct {
	net.Conn
	calls []string
}

func (c *writeLog) SetDeadline(time.Time) error { c.calls = append(c.calls, "deadline"); return nil }
func (c *writeLog) Write(p []byte) (int, error) {
	c.calls = append(c.calls, "write")
	return len(p), nil
}

// The last look comes directly before the write, after the deadline was moved.
func TestGatedConn_LastLookIsDirectlyBeforeTheWrite(t *testing.T) {
	log := &writeLog{}
	looks := 0
	c := &gatedConn{Conn: log, before: func() error { log.calls = append(log.calls, "before"); return nil },
		may: func() bool { looks++; log.calls = append(log.calls, "may"); return looks > 1 }}
	_ = c.SetDeadline(time.Now().Add(time.Minute))
	log.calls = nil
	if _, err := c.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if want := []string{"before", "deadline", "may", "before", "deadline", "may", "write"}; !reflect.DeepEqual(log.calls, want) {
		t.Fatal(log.calls)
	}
}
