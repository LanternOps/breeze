package websocket

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// slowConn is a connection with a slow uplink: what is written arrives at the
// other end at a fixed rate, and a write returns when all of it is through.
type slowConn struct {
	net.Conn
	bytesPerSecond int

	mu       sync.Mutex
	deadline time.Time
}

func (s *slowConn) SetWriteDeadline(at time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deadline = at
	return nil
}

func (s *slowConn) Write(p []byte) (int, error) {
	s.mu.Lock()
	deadline := s.deadline
	s.mu.Unlock()
	takes := time.Duration(len(p)) * time.Second / time.Duration(s.bytesPerSecond)
	if left := time.Until(deadline); !deadline.IsZero() && left < takes {
		time.Sleep(max(left, 0))
		return 0, os.ErrDeadlineExceeded
	}
	time.Sleep(takes)
	return s.Conn.Write(p)
}

// newSlowClient returns a client whose connection to a test server has a slow
// uplink. The server hands every message to onMessage and answers pings.
func newSlowClient(t *testing.T, bytesPerSecond int, onMessage func(messageType int, data []byte)) *Client {
	t.Helper()
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		for {
			messageType, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			onMessage(messageType, data)
		}
	}))
	t.Cleanup(server.Close)

	dialer := websocket.Dialer{NetDial: func(network, addr string) (net.Conn, error) {
		conn, err := net.Dial(network, addr)
		if err != nil {
			return nil, err
		}
		return &slowConn{Conn: conn, bytesPerSecond: bytesPerSecond}, nil
	}}
	conn, resp, err := dialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	t.Cleanup(func() { _ = conn.Close() })

	c := New(&Config{}, func(Command) CommandResult { return CommandResult{Status: "completed"} })
	c.conn = conn
	return c
}
