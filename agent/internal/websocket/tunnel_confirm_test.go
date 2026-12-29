package websocket

import (
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// confirmServer is a server that can stop to answer pings, and whose connection
// can be cut.
type confirmServer struct {
	arrivals
	silent atomic.Bool
	pings  atomic.Int32
	conns  chan *websocket.Conn
}

func startConfirmClient(t *testing.T, r *laneRecorder) (*Client, *confirmServer) {
	t.Helper()
	s := &confirmServer{conns: make(chan *websocket.Conn, 10)}
	srv := newTestServer(t, func(conn *websocket.Conn) {
		answer := conn.PingHandler()
		conn.SetPingHandler(func(data string) error {
			if strings.HasPrefix(data, confirmPingPrefix) {
				s.pings.Add(1)
			}
			if s.silent.Load() {
				return nil
			}
			return answer(data)
		})
		s.conns <- conn
		for {
			messageType, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			s.note(messageType, data)
		}
	})
	t.Cleanup(srv.Close)
	c := newTestClient(srv.URL, r.handle)
	c.startWindow, c.firstWindow = 0, 10*time.Millisecond
	go c.Start()
	t.Cleanup(c.Stop)
	return c, s
}

func (s *confirmServer) nextConn(t *testing.T) *websocket.Conn {
	t.Helper()
	select {
	case conn := <-s.conns:
		return conn
	case <-time.After(20 * time.Second):
		t.Fatal("the agent does not connect")
		return nil
	}
}

func unconfirmedTunnels(c *Client) []string {
	c.streams.mu.Lock()
	defer c.streams.mu.Unlock()
	var ids []string
	for id := range c.streams.unconfirmed.last {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids
}

// The write of a piece went well, and still nobody knows whether it arrived.
func TestATunnelWithUnconfirmedDataEndsWithItsConnection(t *testing.T) {
	r := &laneRecorder{}
	c, s := startConfirmClient(t, r)
	conn := s.nextConn(t)
	mustSend(t, c, pumpTunnelB, "confirmed")
	s.await(t, 1)
	eventually(t, "the first tunnel's data is confirmed", func() bool { return len(unconfirmedTunnels(c)) == 0 })

	s.silent.Store(true)
	mustSend(t, c, pumpTunnelA, "not confirmed")
	eventually(t, "the second tunnel's data waits", func() bool {
		return slices.Equal(unconfirmedTunnels(c), []string{pumpTunnelA})
	})
	_ = conn.Close()
	s.nextConn(t)
	s.silent.Store(false)

	eventually(t, "the device's side is closed", func() bool { return r.count(cmdTunnelClose) == 1 })
	want := "close:" + pumpTunnelA + ":tunnel data could not be delivered: the connection to the server was lost"
	eventually(t, "the server is told", func() bool { return slices.Contains(s.all(), want) })
	if err := c.SendTunnelData(pumpTunnelA, []byte("x"), nil); err != ErrTunnelClosed {
		t.Fatalf("data of the ended tunnel is taken: %v", err)
	}
	mustSend(t, c, pumpTunnelB, "goes on")
	eventually(t, "the idle tunnel goes on", func() bool {
		return slices.Contains(s.all(), "data:"+pumpTunnelB+":goes on")
	})
	if n := r.count(cmdTunnelClose); n != 1 {
		t.Fatalf("%d tunnels were closed, want 1", n)
	}
}

func TestOnePingConfirmsManyPieces(t *testing.T) {
	c, s := startConfirmClient(t, &laneRecorder{})
	s.nextConn(t)
	s.silent.Store(true) // the first ping stays under way
	const pieces = 200
	for range pieces {
		mustSend(t, c, pumpTunnelA, "x")
	}
	s.await(t, pieces)
	time.Sleep(50 * time.Millisecond)
	if n := s.pings.Load(); n != 1 {
		t.Fatalf("%d pings for %d pieces with none answered, want 1", n, pieces)
	}
}

func TestOnlyThePongUnderWayConfirms(t *testing.T) {
	c := newSlowClient(t, fastUplink, func(int, []byte) {})
	c.tunnelPieceWritten(pumpTunnelA) // 1
	if err := c.sendConfirmPing(c.conn); err != nil {
		t.Fatal(err)
	}
	c.tunnelPieceWritten(pumpTunnelB) // 2, after the ping
	for _, other := range []string{"", "tunnel-data-", "tunnel-data-x", "tunnel-data-2", "tunnel-data-99"} {
		c.handlePong(other)
	}
	if got := unconfirmedTunnels(c); len(got) != 2 {
		t.Fatalf("waiting = %v, want both tunnels", got)
	}
	<-c.confirmChan
	c.handlePong("tunnel-data-1")
	if got := unconfirmedTunnels(c); !slices.Equal(got, []string{pumpTunnelB}) {
		t.Fatalf("waiting = %v, want the piece after the ping", got)
	}
	if len(c.confirmChan) != 1 {
		t.Fatal("no ping is asked for the piece after the first one")
	}
}

// Its close is on its way already; a second one would name a wrong reason.
func TestATunnelTheDeviceClosedIsNotEndedAgain(t *testing.T) {
	r := &laneRecorder{}
	c := New(&Config{}, r.handle)
	c.tunnelPieceWritten(pumpTunnelA)
	if !c.tunnelPieceComes(pumpTunnelA) {
		t.Fatal("the tunnel has ended")
	}
	if err := c.SendResult(closeResult(pumpTunnelA, "bye")); err != nil {
		t.Fatal(err)
	}
	c.tunnelPieceWritten(pumpTunnelA) // the last piece, before the close
	c.tunnelPieceDone(pumpTunnelA)
	c.endUnconfirmedTunnels()
	time.Sleep(20 * time.Millisecond)
	if r.count(cmdTunnelClose) != 0 || len(c.resultChan) != 1 {
		t.Fatalf("closes = %d, reports = %d; want 0 and 1", r.count(cmdTunnelClose), len(c.resultChan))
	}
}
