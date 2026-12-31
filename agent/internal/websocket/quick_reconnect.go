package websocket

import (
	"errors"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

// The quick return (#15154): while a remote desktop session depends on this
// connection (QuickReconnectWanted), the agent comes back within seconds after
// a loss, so that the session can continue.
//
// It only ever replaces a wait of the ordinary backoff, for at most
// quickReturnWindow after the loss, and only while nothing the server said
// asks for patience. The step of the ordinary backoff does not notice it.
const (
	quickReturnWindow = 10 * time.Second

	quickFirstWaitMin = minReconnectDelay
	quickFirstWaitMax = 2 * time.Second
	quickNextWaitMin  = 1 * time.Second
	quickNextWaitMax  = 3 * time.Second
)

// quickReturn is the state of the quick return after the newest loss. Owned by
// the reconnect-loop goroutine. The zero value is "no connection lost yet".
type quickReturn struct {
	until  time.Time // the end of the window; zero before the first loss
	closed bool      // the server asked for patience, or the window is used up
	tried  bool      // the first wait after the loss is over
	logged bool
}

// lost notes that a connection ended. After the first loss, a connection that
// did not last does not start a new window: a server that accepts and closes at once gets the quick
// tries of one window, and then the ordinary, growing waits.
func (q *quickReturn) lost(now time.Time, kind disconnectKind, code int, lasted time.Duration, drained bool) {
	if q.until.IsZero() || lasted > stableConnectionThreshold {
		*q = quickReturn{until: now.Add(quickReturnWindow)}
	}
	if drained || !closeAllowsQuickReturn(code) {
		q.closed = true
	}
	if kind == disconnectLocal {
		q.tried = true // the ordinary wait is the first one, see afterLoss
	}
}

// closeAllowsQuickReturn lists the close codes after which nothing speaks
// against coming back at once. Every other code keeps the ordinary waits: a
// denied credential (4001), a superseded socket (4002) or lease (4042), a pong
// timeout (4008), quarantine (4041), a policy violation (1008), and any code
// this agent does not know.
func closeAllowsQuickReturn(code int) bool {
	switch code {
	case websocket.CloseNormalClosure, websocket.CloseGoingAway, closeReconnectRequired,
		websocket.CloseAbnormalClosure, // no close frame: the connection broke
		websocket.CloseInternalServerErr, websocket.CloseServiceRestart:
		return true
	}
	return false
}

// dialFailed notes a failed dial. An HTTP answer is a refusal and ends the
// quick return until the next loss, except from a proxy that found no server
// behind it (502, 504) and named no time to wait.
func (q *quickReturn) dialFailed(err error) {
	var refused *upgradeRefusedError
	if !errors.As(err, &refused) {
		return
	}
	noServer := refused.StatusCode == http.StatusBadGateway || refused.StatusCode == http.StatusGatewayTimeout
	if !noServer || refused.retryAfterSent {
		q.closed = true
	}
}

// next returns the quick wait, or false when the ordinary one applies.
func (q *quickReturn) next(b *reconnectBackoff, now time.Time) (time.Duration, bool) {
	if q.closed || q.until.IsZero() {
		return 0, false
	}
	lo, hi := quickFirstWaitMin, quickFirstWaitMax
	if q.tried {
		lo, hi = quickNextWaitMin, quickNextWaitMax
	}
	d := b.uniform(lo, hi)
	if now.Add(d).After(q.until) {
		q.closed = true
		return 0, false
	}
	q.tried = true
	return d, true
}

// reconnectWaits decides every wait of the reconnect loop after a connection
// or a dial failed.
type reconnectWaits struct {
	backoff *reconnectBackoff
	quick   quickReturn
	wanted  func() bool // nil: never
}

func (w *reconnectWaits) quickWanted() bool { return w.wanted != nil && w.wanted() }

func (w *reconnectWaits) afterDialFailure(err error) time.Duration {
	w.quick.dialFailed(err)
	if w.quickWanted() {
		if d, ok := w.quickWait(); ok {
			return d
		}
	}
	return w.backoff.afterDialFailure(err)
}

// afterLoss is the wait after a connection that was up. drainWithin is the
// server's drain hint, if drained.
func (w *reconnectWaits) afterLoss(kind disconnectKind, code int, lasted, drainWithin time.Duration, drained bool) time.Duration {
	// First, and always: the ordinary backoff keeps its own account of the loss.
	var d time.Duration
	if drained {
		d = w.backoff.afterDrainedDisconnect(kind, lasted, drainWithin)
	} else {
		d = w.backoff.afterDisconnect(kind, lasted)
	}
	w.quick.lost(wsClock.Now(), kind, code, lasted, drained)
	// After a close of the agent's own the ordinary wait is the shorter one.
	if w.quickWanted() && kind != disconnectLocal {
		if q, ok := w.quickWait(); ok {
			return q
		}
	}
	return d
}

func (w *reconnectWaits) quickWait() (time.Duration, bool) {
	d, ok := w.quick.next(w.backoff, wsClock.Now())
	if ok && !w.quick.logged {
		w.quick.logged = true
		log.Info("connecting again quickly: a remote desktop session depends on the connection",
			"retryIn", d, "forAtMost", quickReturnWindow)
	}
	return d, ok
}
