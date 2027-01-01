package desktop

// The session backend seam (#12117 W3). A Linux desktop helper process may
// register one capture backend; each WebRTC desktop session then opens one
// BackendSession and takes both its capture source and its input sink from
// it (a portal RemoteDesktop session owns both). Without a registered
// backend every session runs exactly today's capturer and input code.
//
// Only the Linux desktop-helper process registers a backend; the root agent
// never does (pinned by TestRootAgentNeverRegistersBackend). The Wayland
// backend is registered there. Wayland devices keep reporting
// wayland_unsupported until desktop_wayland_helper is on and a bound helper
// reports that it can capture.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// SessionBackend opens one capture source and its matching input sink as a
// pair (a portal RemoteDesktop session owns both). Registered only by the
// Linux desktop-helper process; the root agent never registers one.
type SessionBackend interface {
	// Open starts one backend session for a desktop session. It may wait on
	// the user (a portal consent dialog) until ctx ends.
	Open(ctx context.Context, cfg CaptureConfig) (BackendSession, error)
	// Probe reports whether this process can capture: nil = it can. It runs
	// unprivileged, in the helper, and must not show any UI.
	Probe(ctx context.Context) error
}

// BackendSession is one open capture source and its input sink.
//
// The desktop session closes the capturer from Capturer() through its own
// Close when it tears down, and then calls Close here; Close must release
// everything (capture and input) and both closes must be idempotent and
// safe in either order.
type BackendSession interface {
	Capturer() ScreenCapturer
	Input() InputHandler
	// Done is closed when the source ends on its own (portal revoked,
	// compositor gone); Err then reports why. ErrShareStopped for a user revoke.
	Done() <-chan struct{}
	Err() error
	Close() error
}

// WaylandBackendCompiled is root-side truth about this build (helper and
// root are the same binary): whether it contains the Wayland capture
// backend. Root clamps a Linux desktop helper's CanCapture claim with it,
// and only while desktop_wayland_helper is on.
const WaylandBackendCompiled = true

// ErrShareStopped is a backend session's Err when the user stopped sharing.
var ErrShareStopped = errors.New("desktop share stopped by the user")

// Stop reasons a desktop session reports when its backend source ends.
const (
	StopReasonShareStopped = "share_stopped"
	StopReasonCaptureEnded = "capture_ended"
)

// sessionBackendOpenTimeout bounds opening a backend session. Root gives the
// whole desktop start 30 s, and after Open the session still probes capture,
// builds the encoder and gathers ICE (up to ~6 s), so a start that waits on
// the user ends here, with a reason, well before root gives up on the helper.
const sessionBackendOpenTimeout = 20 * time.Second

var (
	sessionBackendMu sync.Mutex
	sessionBackend   SessionBackend
)

// RegisterSessionBackend installs the process's session backend. It panics
// on a nil backend or when called twice: a process has one capture source
// and registers it once, at start-up, before any desktop session.
func RegisterSessionBackend(b SessionBackend) {
	if b == nil {
		panic("desktop: nil session backend")
	}
	sessionBackendMu.Lock()
	defer sessionBackendMu.Unlock()
	if sessionBackend != nil {
		panic("desktop: session backend registered twice")
	}
	sessionBackend = b
}

// SessionBackendRegistered reports whether a session backend is installed.
func SessionBackendRegistered() bool {
	return registeredSessionBackend() != nil
}

// ProbeRegisteredSessionBackend asks the registered backend whether this
// process can capture. The Linux desktop helper calls it while building its
// capability advertisement. No UI, and an error when nothing is registered.
func ProbeRegisteredSessionBackend(ctx context.Context) error {
	b := registeredSessionBackend()
	if b == nil {
		return errors.New("no session backend is registered")
	}
	return b.Probe(ctx)
}

func registeredSessionBackend() SessionBackend {
	sessionBackendMu.Lock()
	defer sessionBackendMu.Unlock()
	return sessionBackend
}

// openRegisteredBackendSession opens a backend session for a new desktop
// session when a backend is registered; (nil, nil) when none is.
func openRegisteredBackendSession(cfg CaptureConfig) (BackendSession, error) {
	b := registeredSessionBackend()
	if b == nil {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), sessionBackendOpenTimeout)
	defer cancel()
	bs, err := b.Open(ctx, cfg)
	if err != nil {
		if bs != nil {
			// Nothing will own a session handed back with an error.
			_ = bs.Close()
		}
		return nil, fmt.Errorf("open capture session: %w", err)
	}
	if bs == nil {
		return nil, errors.New("open capture session: backend returned no session")
	}
	return bs, nil
}

// sessionInputHandler is a desktop session's input sink: the backend
// session's when there is one, else the platform handler, as before.
func sessionInputHandler(bs BackendSession, desktopContext string) InputHandler {
	if bs != nil {
		return bs.Input()
	}
	return NewInputHandler(desktopContext)
}

// openSessionCaptureSource is a desktop session's first capturer: the
// backend session's when there is one, else open() — today's path.
func openSessionCaptureSource(bs BackendSession, open func() (ScreenCapturer, error)) (ScreenCapturer, error) {
	if bs == nil {
		return open()
	}
	c := bs.Capturer()
	if c == nil {
		return nil, errors.New("capture session has no capture source")
	}
	return c, nil
}

// openMonitorCapturer opens a capturer for another display of a running
// session. A backend session's source is the one stream the user shared, so
// it cannot be re-targeted.
func (s *Session) openMonitorCapturer(cfg CaptureConfig) (ScreenCapturer, error) {
	if s.backend != nil {
		return nil, fmt.Errorf("%w: display switching is not available for this capture source", ErrNotSupported)
	}
	return openDisplayCapturer(cfg)
}

// openDisplayCapturer is openSessionCapturer; a var so tests can hand a
// monitor switch a capturer of their own.
var openDisplayCapturer = openSessionCapturer

// backendStopReason is the reason a session reports when its backend source
// ended on its own.
func backendStopReason(err error) string {
	if errors.Is(err, ErrShareStopped) {
		return StopReasonShareStopped
	}
	return StopReasonCaptureEnded
}

// watchSessionBackend ends a desktop session when its backend source ends
// on its own, and reports why (share_stopped or capture_ended), once. It
// returns when the session stops for any other reason; that stopper reports.
func (m *SessionManager) watchSessionBackend(sessionID string, s *Session, bs BackendSession) {
	select {
	case <-s.done:
		return
	case <-bs.Done():
	}
	select {
	case <-s.done:
		return // already stopping for another reason
	default:
	}
	reason := backendStopReason(bs.Err())
	errText := ""
	if err := bs.Err(); err != nil {
		errText = err.Error()
	}
	slog.Warn("Desktop capture source ended, stopping the session",
		"session", sessionID, "reason", reason, "error", errText)
	m.mu.Lock()
	if cur, ok := m.sessions[sessionID]; ok && cur == s {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	s.StopWithReason(reason)
	m.notifyActivity()
	if s.LastStopReason() != reason {
		return // another stop won the race and reports for itself
	}
	// A live peer connection reports the stop itself: StopWithReason closes
	// it, and its Closed state handler sends OnSessionStopped with this
	// reason. Reporting here too would send the disconnect twice.
	if s.peerConn != nil {
		return
	}
	if m.OnSessionStopped != nil {
		go rtcguard.Func2("session stopped report", m.OnSessionStopped)(sessionID, reason)
	}
}
