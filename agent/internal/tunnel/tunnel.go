package tunnel

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/observability"
)

var log = logging.L("tunnel")

const (
	readBufSize = 32 * 1024 // 32KB read chunks
	dialTimeout = 10 * time.Second
)

// defaultWriteTimeout bounds each Write to the local target. Without it a
// stalled target (full TCP send buffer, wedged VNC server) blocks the calling
// worker forever, pinning the command payload that carried the data and
// permanently shrinking the command worker pool (issue #2387). Tests shorten
// the bound via the Session.writeTimeout field.
const defaultWriteTimeout = 30 * time.Second

// errRelayPanicked is reported when one of a session's goroutines panicked.
var errRelayPanicked = errors.New("the relay of the tunnel failed")

// DataCallback takes the data read from the TCP connection, in order, one call
// at a time. The callee may keep data. It may block, which slows the target
// down; it must return once closed is closed, because the tunnel is gone then.
type DataCallback func(tunnelID string, data []byte, closed <-chan struct{})

// CloseCallback is called when the tunnel is closed.
type CloseCallback func(tunnelID string, err error)

// Session represents a single TCP tunnel relay session.
type Session struct {
	ID         string
	TargetHost string
	TargetPort int
	TunnelType string // "vnc" or "proxy"

	conn net.Conn
	// writeTimeout bounds each Write; non-positive means defaultWriteTimeout.
	// Set before the session is used (tests only) — never mutated afterwards.
	writeTimeout time.Duration
	// closeReason records why the session was torn down (e.g. a write
	// timeout) so sendLoop's onClose reports the true cause instead of the
	// read-side symptom ("use of closed network connection").
	closeReason atomic.Value // stores error
	done        chan struct{}
	closeOnce   sync.Once
	onData      DataCallback
	onClose     CloseCallback
	bytesSent   atomic.Int64
	bytesRecv   atomic.Int64
	lastActive  atomic.Int64 // unix timestamp
	createdAt   time.Time
}

// Open dials the target and starts a relay that calls onData for each piece.
// The session runs until Close is called or the TCP connection is broken.
func Open(id, host string, port int, tunnelType string, onData DataCallback, onClose CloseCallback) (*Session, error) {
	if onData == nil {
		return nil, fmt.Errorf("onData callback must not be nil")
	}

	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))

	conn, err := net.DialTimeout("tcp", addr, dialTimeout)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", addr, err)
	}

	s := &Session{
		ID:         id,
		TargetHost: host,
		TargetPort: port,
		TunnelType: tunnelType,
		conn:       conn,
		done:       make(chan struct{}),
		onData:     onData,
		onClose:    onClose,
		createdAt:  time.Now(),
	}
	s.touch()

	s.start()

	log.Info("tunnel opened",
		"tunnelId", id,
		"target", addr,
		"type", tunnelType,
	)
	return s, nil
}

// Write sends data from the API/browser side into the TCP connection.
func (s *Session) Write(data []byte) error {
	select {
	case <-s.done:
		return fmt.Errorf("tunnel %s is closed", s.ID)
	default:
	}

	timeout := s.writeTimeout
	if timeout <= 0 {
		timeout = defaultWriteTimeout
	}

	// Bound the write so a stalled target cannot wedge the caller forever.
	// On timeout the session is torn down rather than left running: the
	// write may have partially flushed, corrupting the VNC/proxy stream
	// framing, and a target that stalled for the full deadline is presumed
	// dead.
	if err := s.conn.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return fmt.Errorf("set write deadline for %s:%d: %w", s.TargetHost, s.TargetPort, err)
	}
	n, err := s.conn.Write(data)
	if err != nil {
		wrapped := fmt.Errorf("write to %s:%d: %w", s.TargetHost, s.TargetPort, err)
		if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
			log.Warn("tunnel write timed out, closing session",
				"tunnelId", s.ID,
				"target", fmt.Sprintf("%s:%d", s.TargetHost, s.TargetPort),
				"timeout", timeout.String(),
			)
			s.closeReason.Store(fmt.Errorf("tunnel write timed out after %s: %w", timeout, wrapped))
			s.Close()
		}
		return wrapped
	}
	s.bytesSent.Add(int64(n))
	s.touch()
	return nil
}

// Close tears down the TCP connection and ends the relay's goroutines.
func (s *Session) Close() {
	s.closeOnce.Do(func() {
		close(s.done)
		s.conn.Close()
		log.Info("tunnel closed",
			"tunnelId", s.ID,
			"bytesSent", s.bytesSent.Load(),
			"bytesRecv", s.bytesRecv.Load(),
			"duration", time.Since(s.createdAt).String(),
		)
	})
}

// BytesSent returns total bytes written to the target.
func (s *Session) BytesSent() int64 { return s.bytesSent.Load() }

// BytesRecv returns total bytes read from the target.
func (s *Session) BytesRecv() int64 { return s.bytesRecv.Load() }

// LastActive returns the unix timestamp of the last read or write.
func (s *Session) LastActive() int64 { return s.lastActive.Load() }

// CreatedAt returns when the session was created.
func (s *Session) CreatedAt() time.Time { return s.createdAt }

func (s *Session) touch() {
	s.lastActive.Store(time.Now().Unix())
}

// start runs the two halves of the relay. Reading and sending are apart, so that
// what the target sends during a slow send goes out together afterwards.
func (s *Session) start() {
	gathered := newPieceBuffer()
	readErr := make(chan error, 1)
	go func() {
		// Sent whatever happens: sendLoop waits for it.
		err := errRelayPanicked
		defer func() { readErr <- err }()
		defer observability.Recoverer("tunnel.readLoop")
		err = s.readLoop(gathered)
	}()
	go func() {
		defer observability.Recoverer("tunnel.sendLoop")
		s.sendLoop(gathered, readErr)
	}()
}

// readLoop gathers what the target sends until it closes, or the session does.
func (s *Session) readLoop(gathered *pieceBuffer) error {
	defer gathered.end()
	buf := make([]byte, readBufSize)
	for {
		select {
		case <-s.done:
			return nil
		default:
		}

		n, err := s.conn.Read(buf)
		if n > 0 {
			s.bytesRecv.Add(int64(n))
			s.touch()
			if !gathered.add(buf[:n], s.done) {
				return nil
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// sendLoop hands the gathered data to onData, and calls onClose after the last
// of it. When the session is closed from this side, the rest is of no use to
// anyone and is dropped.
func (s *Session) sendLoop(gathered *pieceBuffer, readErr <-chan error) {
	panicked := true
	defer func() {
		s.Close()
		closeErr := <-readErr // the read ends with the connection, at the latest
		if panicked {
			closeErr = errRelayPanicked
		}
		// A recorded close reason (e.g. write timeout) is the true cause;
		// the read error here is usually just its symptom.
		if reason, ok := s.closeReason.Load().(error); ok {
			closeErr = reason
		}
		if s.onClose != nil {
			s.onClose(s.ID, closeErr)
		}
	}()

	for {
		piece := gathered.next(s.done)
		if piece == nil {
			panicked = false
			return
		}
		s.onData(s.ID, piece, s.done)
	}
}
