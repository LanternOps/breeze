package websocket

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/netcache"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/offload"
	"github.com/breeze-rmm/agent/internal/parked"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/systemrestore"
	"github.com/breeze-rmm/agent/internal/wire"
)

var log = logging.L("websocket")

const (
	writeWait  = 10 * time.Second
	pongWait   = 60 * time.Second
	pingPeriod = (pongWait * 9) / 10
	// maxMessageSize bounds inbound WS frames via conn.SetReadLimit. Exceeding
	// it is NOT a graceful rejection: gorilla returns ErrReadLimit and closes
	// the connection, forcing a reconnect — so keep generous headroom over the
	// largest legitimate frame. Audited 2026-07 (issue #2399): the largest
	// legit server→agent frame is a file_write command at ~5.6MB (4MB decoded
	// cap, tools.MaxFileWriteSize, base64-encoded + JSON envelope); the
	// "connected" welcome frame's pending-command batch is budgeted
	// server-side to 6MB of payloads. Everything else (http_request ~1.37MB,
	// tunnel_data ~1.33MB, scripts 1MB, terminal input 256KB, desktop SDP
	// 64KB) is far smaller. 16MB ≈ 2.8x the largest legit frame; the
	// relationship is pinned by TestMaxMessageSizeCoversLargestLegitimateFrame.
	maxMessageSize = 16 * 1024 * 1024
	initialBackoff = 1 * time.Second
	maxBackoff     = 60 * time.Second
	backoffFactor  = 2.0
	jitterFactor   = 0.3
)

const capabilityTerminalOutputBase64 = "terminal_output_base64"

var terminalOutputEnqueueTimeout = 5 * time.Second

// Config holds WebSocket client configuration
type Config struct {
	ServerURL string
	AgentID   string
	AuthToken *secmem.SecureString
	TLSConfig *tls.Config
	// FirstReconnectWindow bounds the spread of the redial after a stable
	// socket the server closed (W09, #8148). nil means
	// defaultFirstReconnectWindow (30 s); a value is clamped to [0, 300 s],
	// and any value at or below 5 s gives #9145's 1–5 s spread.
	FirstReconnectWindow *time.Duration
	// StartDialWindow bounds the uniform wait before the process's first
	// dial. nil means defaultStartDialWindow (10 s); a value is clamped to
	// [0, 10 s]. Tests that start a client set it to 0.
	StartDialWindow *time.Duration
	// Parked is the process's holding-area state (#8318 D-1a). While it
	// reads parked the loop does not dial: it waits for the state to change
	// (and redials at once when the device is assigned), probing once every
	// parkedProbeInterval. A refused upgrade that names
	// device_pending_assignment is reported into it. Nil keeps the old
	// behaviour.
	Parked *parked.State
}

// Command represents a command received via WebSocket
type Command struct {
	ID      string         `json:"id"`
	Type    string         `json:"type"`
	Payload map[string]any `json:"payload"`
	// RedeliveryOf is set only on a reconcile re-send (#14621): the requestId
	// of the request in which this agent answered that it never accepted ID.
	RedeliveryOf string `json:"redeliveryOf,omitempty"`
	// AgentSession is the session the connection that delivered this command was
	// opened under (Client.SessionID), empty if it named none. Set by the read
	// pump, never from the wire.
	AgentSession string `json:"-"`
	// Reconcile is what that connection's welcome says about command reconcile:
	// if the server offers it, it may ask about this delivery later. Set by the
	// read pump; nil elsewhere, for no offer.
	Reconcile *ReconcileOffer `json:"-"`
}

// CommandResult is the WS wire form of a command execution result.
//
// Stdout, Stderr and ExitCode mirror the server's command_result schema
// (apps/api/src/routes/agentWs.ts, commandResultSchema). ExitCode is
// deliberately NOT omitempty — matching tools.CommandResult — because the
// server persists `result.exitCode ?? null`: omitting the zero value would
// store NULL exit_code for every successful (exit-0) script run (#2474).
// Failure paths that never spawn a process send a synthetic exit code 1 so
// exitCode:0 always means "a process ran and exited cleanly".
type CommandResult struct {
	Type      string `json:"type"`
	CommandID string `json:"commandId"`
	Status    string `json:"status"`
	ExitCode  int    `json:"exitCode"`
	Stdout    string `json:"stdout,omitempty"`
	Stderr    string `json:"stderr,omitempty"`
	Result    any    `json:"result,omitempty"`
	Error     string `json:"error,omitempty"`
	// #4026 typed refusal code, mirrored from tools.CommandResult so the
	// server can classify a failure without matching Error's prose.
	ErrorCode wire.CommandErrorCode `json:"errorCode,omitempty"`
	// #3525 cancellation marker, mirrored from tools.CommandResult. The
	// WebSocket leg is the primary result channel, so dropping these here would
	// mean the server only ever saw the marker on the HTTP fallback.
	Cancelled            bool   `json:"cancelled,omitempty"`
	CancelledByCommandID string `json:"cancelledByCommandId,omitempty"`
	// #4609 System Restore checkpoint outcome, mirrored from
	// tools.CommandResult. Top-level, never folded into Result.
	RestorePoint *systemrestore.Outcome `json:"restorePoint,omitempty"`
	// Interim marks a reply that only says the work was accepted; the outcome
	// follows under the same command id (a queued or started backup). It is set
	// where the command type is known, and is neither sent nor stored.
	Interim bool `json:"-"`
}

// outboundResult pairs a marshalled command-result frame with the structured
// result it was encoded from, so writePump can hand the structured value back
// to the outbox owner (OnResultWriteFailed) if the write is dropped — see the
// resultChan handling in writePump. The bytes are marshalled once in
// SendResult so the pump never has to re-encode.
type outboundResult struct {
	data   []byte
	result CommandResult
	// storedGen is the generation under which the owner has exactly this result
	// on disk (StoredResult), 0 when it has not.
	storedGen uint64
}

// CommandHandler processes commands received via WebSocket
type CommandHandler func(cmd Command) CommandResult

// Client manages the WebSocket connection to the server
type Client struct {
	// BeginBackupStartup shares the first-contact backup report with HTTP.
	BeginBackupStartup func(context.Context, http.Header) func(bool)

	// SessionID, if set, returns the agent session to name on the upgrade
	// request (AgentSessionHeader), or "" for none (#14621). Must not block: it
	// is called on every dial. Set once before Start().
	SessionID func() string

	// OnReconcileOffered runs when a welcome offers command reconcile (#14621),
	// at most once for a connection, before OnConnected. OnReconcileRequest runs
	// for each request that follows a hello. Both run on the read pump and must not
	// block. Set once before Start().
	OnReconcileOffered func(*ReconcileConn)
	OnReconcileRequest func(*ReconcileConn, ReconcileRequest)

	config               *Config
	serverURLMu          sync.RWMutex
	tlsConfigMu          sync.RWMutex
	conn                 *websocket.Conn
	session              string // the one conn was opened under; guarded by connMu
	connMu               sync.RWMutex
	capabilitiesMu       sync.RWMutex
	terminalOutputBase64 bool
	// serverCapabilities holds the full capability set advertised by the
	// server's most recent "connected" handshake message, keyed by name.
	// Reset to nil on every (re)connect until the next handshake lands, so a
	// dropped connection never leaves a stale capability latched on.
	serverCapabilities map[string]bool
	cmdHandler         CommandHandler
	done               chan struct{}
	sendChan           chan []byte
	// boundChan carries the frames of a ReconcileConn.
	boundChan chan boundFrame
	// resultChan carries command results on a dedicated path (separate from the
	// generic sendChan) so writePump can distinguish a terminal command result
	// from an ephemeral status/progress frame. A result popped from this
	// channel that then fails to write (conn nil during a teardown gap, or a
	// WriteMessage error) is handed to OnResultWriteFailed instead of being
	// dropped — closing the loss window where SendResult reported success but
	// the frame never reached the wire. Results still buffered in this channel
	// when a pump exits are NOT drained: the next reconnect's writePump drains
	// them onto the fresh connection, so a plain WS blip loses nothing.
	resultChan      chan outboundResult
	binaryFrameChan chan []byte
	// orderedCmdChan carries order-sensitive interactive commands (terminal
	// input/resize/lifecycle) to a single consumer goroutine. Dispatching every
	// command on its own goroutine (`go processCommand`) is fine for
	// independent commands, but terminal_data frames are a byte stream into a
	// PTY: back-to-back frames raced by the scheduler write out of order and
	// scramble the shell input (#2870). One channel + one consumer preserves
	// arrival order end-to-end. The pump is lazily started on first ordered
	// command and lives for the client lifetime (not per connection), so
	// ordering also holds across reconnects.
	orderedCmdChan  chan Command
	orderedPumpOnce sync.Once
	// streams holds the lanes of desktop input and tunnel data (stream_lanes.go).
	streams streamLanes
	// orderedEnqueueTimeout bounds how long dispatchCommand may block the
	// read pump waiting for lane space. Overridable in tests; defaults to
	// defaultOrderedEnqueueTimeout.
	orderedEnqueueTimeout time.Duration
	stopOnce              sync.Once
	// stopMu makes SendResult's "is the client stopped?" check and its
	// enqueue onto resultChan atomic with respect to Stop closing done
	// (#8296). SendResult holds the read lock across both (the enqueue never
	// blocks); Stop takes the write lock to close done. Once Stop has the
	// lock, no further result can enter resultChan, so its drain to the
	// outbox is complete rather than racing a late enqueue.
	stopMu    sync.RWMutex
	isRunning bool
	runningMu sync.RWMutex
	// localClose is set by ForceReconnect when it drops a live connection, so
	// the reconnect loop can tell an agent-initiated drop (re-dial quickly)
	// from a server-initiated close (back off, #8841). Guarded by connMu when
	// set; swapped by the reconnect loop once the pumps have exited.
	localClose atomic.Bool

	// OnConnected, if set, is invoked synchronously from the read pump once
	// the server's "connected" welcome frame has been parsed — i.e. after a
	// full (re)connect handshake, not just a raw TCP/TLS dial. This is the
	// same message the capability negotiation handshake uses. Callers (e.g.
	// the heartbeat's backup-result outbox) use it to retry anything that
	// couldn't be sent before the last disconnect. Must not block: it runs
	// inline before the pump resumes reading. Set once at construction time,
	// before Start() is called — never mutated afterwards, so it's safe to
	// read without a lock.
	OnConnected func()

	// OnDisconnected, if set, is called once for each connection that was up, as
	// soon as nothing more is read from it: also when the agent closed it itself
	// (ForceReconnect), but not for a failed dial, and not after Stop. The write
	// pump may still be busy. underWay holds the desktop sessions whose input is
	// still being handled; the channel closes when that is through. No other
	// input of that connection starts after the call. Must not block: it runs on
	// the reconnect loop. Set once before Start().
	OnDisconnected func(underWay map[string]<-chan struct{})

	// QuickReconnectWanted, if set, says whether something depends on a quick
	// return of a lost connection (quick_reconnect.go). Asked once for each wait
	// of the reconnect loop. Must not block. Set once before Start().
	QuickReconnectWanted func() bool

	// OnResultWriteFailed, if set, is invoked from writePump when a command
	// result popped off resultChan cannot be delivered to the wire — either the
	// connection was already torn down (conn == nil) or WriteMessage returned an
	// error. Without this, SendResult would have already reported success (the
	// frame made it into the channel) yet the terminal result would be silently
	// lost on a WS blip. The heartbeat layer sets this to re-persist the result
	// to its result outbox, which the next reconnect replays. It may block on a
	// disk: calls run one at a time, in hand-over order, on a goroutine of their
	// own (undelivered), never on a pump. Set once at construction time (see
	// SetWebSocketClient), before Start(), so it needs no lock.
	//
	// NOTE: this hook fires for EVERY failed command-result write, not just
	// backup results — writePump can't tell them apart. That is deliberately
	// safe: the outbox re-sends via SendResult and the server tolerates a late
	// or duplicate terminal result. A write the OS accepted but the server
	// never processed does not reach this hook: OnResultAcked covers that
	// window (#14621).
	OnResultWriteFailed func(CommandResult)

	// OnResultAcked, if set, is invoked from the read pump when the server has
	// answered every frame sent for a command id on this connection and the
	// last answer was an `ack`: the result is recorded, or the server does not
	// want it. The heartbeat deletes its stored copy here and nowhere earlier
	// (#14621). gen is the generation of the stored result those frames carried
	// (StoredResult), 0 when they carried none. Must not block: no frame is
	// read meanwhile. Set once before Start().
	OnResultAcked func(commandID string, gen uint64)

	// OnResultRejected is OnResultAcked for an INVALID_MESSAGE answer: the
	// server will never accept these bytes, so sending them again is useless.
	// Must not block. Set once before Start().
	OnResultRejected func(commandID string, gen uint64)

	// StoredResult and LoadStoredResult, if set, give access to results the
	// owner keeps on disk until OnResultAcked. The resend record of such a
	// result holds no copy of it; a resend reads it back. StoredResult returns
	// the generation under which exactly this result, whose wire form is data,
	// is stored, and 0 when it is not, when it is an interim reply, or when
	// something else is stored under its id. It is called for each frame and
	// must not wait for a disk; LoadStoredResult may. Set once before Start().
	StoredResult     func(result CommandResult, data []byte) (gen uint64)
	LoadStoredResult func(commandID string) (CommandResult, bool)

	// OnResultHandedOff, if set, is invoked from processCommand once a
	// command's result has been handed to a delivery path: accepted into
	// resultChan by SendResult, or — when SendResult refused it (client
	// stopped, channel full) — already passed to OnResultWriteFailed. The
	// heartbeat clears the command's on-disk in-flight journal entry here
	// (#8296); firing it only after the outbox write is what keeps a crash in
	// between from losing both the result and the record that it was running.
	// Runs on the command goroutine. Set once before Start(), so it needs no
	// lock.
	OnResultHandedOff func(CommandResult)

	// PersistResultWhileDisconnected, if set, reports whether a command's
	// result must go to the outbox (OnResultWriteFailed) when it is produced
	// while no socket is held (W09, #8148). The heartbeat answers true only
	// for journaled, server-tracked commands; terminal, tunnel, desktop and
	// monitor results keep buffering in memory, so a long reconnect window
	// does not cost them a disk write each. nil keeps today's buffering.
	// Set once before Start().
	PersistResultWhileDisconnected func(Command) bool

	// OnRevocationLease, if set, is invoked from the read pump when the server
	// answers a revocation-lease renewal. `Revoked` is true for a
	// `revocation_lease_revoked` frame (stop the session NOW).
	//
	// An `unavailable` answer IS delivered, as Unavailable=true.
	// It used to be swallowed on the theory that silence is what the grace
	// window is for — true for an established session, and still how the
	// caller treats it, but a session whose FIRST renewal cannot be served has
	// never been confirmed by the control plane and must stop instead of
	// riding the grace (owner decision 2). The caller makes that distinction;
	// this hook only has to deliver the answer.
	//
	// Must not block: it runs inline on the read pump. Set once at
	// construction time, before Start().
	OnRevocationLease func(msg RevocationLeaseMessage)

	// OnDesktopICECandidate, if set, receives viewer ICE candidates the server
	// relays for a desktop session after the offer (#9182). Must not block: it
	// runs inline on the read pump. Set once before Start().
	OnDesktopICECandidate func(msg DesktopICECandidateMessage)

	// resends is the bounded record of recently sent command results the
	// server may ask for again with RESULT_PROCESSING_FAILED (#7365). See
	// result_resend.go.
	resends *sentResultTracker

	// undelivered hands results that did not go out to OnResultWriteFailed.
	undelivered offload.Queue
	// writerExited closes when the newest connection's write pump has ended.
	// nil before the first one. Guarded by connMu.
	writerExited chan struct{}

	// firstWindow and startWindow pace the reconnect loop (W09, #8148): the
	// spread after a stable socket the server closed, and the wait before the
	// first dial. Set in New; never mutated after Start.
	firstWindow time.Duration
	startWindow time.Duration

	// connStartedAt is when connect() installed the current socket (wsClock).
	// Written and read only on the reconnect-loop goroutine.
	connStartedAt time.Time

	// drain is the server's drain hint for the current socket (drain.go).
	// Loop-goroutine owned, like connStartedAt.
	drain drainHint

	// testHooks are nil in production; tests set them before Start.
	testHooks clientTestHooks
}

// clientTestHooks are synchronisation points for the fake-clock tests.
type clientTestHooks struct {
	// connected receives (non-blocking) after connect installed a socket.
	connected chan<- struct{}
	// beforeInstall runs between a successful dial and the install.
	beforeInstall func()
	// drainStored receives (non-blocking) after readPump stored a drain hint.
	drainStored chan<- struct{}
}

// RevocationLeaseMessage is the server's answer to a revocation-lease renewal.
type RevocationLeaseMessage struct {
	SessionID          string
	Revoked            bool
	Unavailable        bool
	Reason             string
	ExpiresAtUnixMs    int64
	HardDeadlineUnixMs int64
	// ExpiresInMs and HardDeadlineInMs are the same deadlines as the time
	// remaining at the moment the server decided to renew; zero from an older
	// API (#11840). Resolve them with desktop.LeaseExpiry / LeaseHardDeadline
	// against LeaseClockAnchor(), never against the device's wall clock.
	ExpiresInMs      int64
	HardDeadlineInMs int64
	// ReceivedAt is the time.Now() reading taken when the frame was read.
	ReceivedAt time.Time
	// RequestedAt is when this agent queued the renewal request this answer
	// is for, recovered from the renewAnchor the server echoed. Zero when the
	// server echoed none (an older API) or the echo was unusable.
	RequestedAt time.Time
	// StartGeneration is the session's current desktop_start_generation as a
	// canonical decimal string, empty from a pre-W05 API. The
	// agent's durable start fence resyncs from it.
	StartGeneration string
	// TerminationPhase is 'none' | 'pending' | 'confirmed', empty from a
	// pre-W05 API. Anything other than 'none' is a terminal session.
	TerminationPhase string
	// TerminalGeneration accompanies a revoked answer when the server knows
	// it; the tombstone does not depend on it.
	TerminalGeneration string
	// SyncNonce echoes the correlator the agent sent with a fence-resync
	// renewal, so a stalled answer to an earlier attempt cannot satisfy a
	// later one. Empty for ordinary watchdog renewals.
	SyncNonce string
}

// LeaseClockAnchor is the instant the remaining durations are measured from.
//
// Preferably the moment this agent queued the request the answer is for: the
// server decided after it saw that request, so a lease measured from it can
// never end later than the server intended, however long the request, the
// server's checks or the answer took (#11840). It can only end early, by the
// round trip. Without an echo it falls back to the moment the frame was read.
func (m RevocationLeaseMessage) LeaseClockAnchor() time.Time {
	if !m.RequestedAt.IsZero() {
		return m.RequestedAt
	}
	return m.ReceivedAt
}

// leaseAnchorBase is the origin of renewAnchor values: renewal requests carry
// milliseconds elapsed since it, measured on the monotonic clock. The server
// treats the value as opaque and echoes it on its answer. Only elapsed time
// is ever taken from it, never its wall reading (see leaseRequestedAt).
var leaseAnchorBase = time.Now()

// leaseAnchorElapsed is the monotonic time from leaseAnchorBase to t. A
// variable only so tests can simulate a wall-clock step, or a sleep the
// monotonic clock did not count, since the agent started.
var leaseAnchorElapsed = func(t time.Time) time.Duration { return t.Sub(leaseAnchorBase) }

// leaseAnchorNow is the renewAnchor for a request queued now.
func leaseAnchorNow() int64 {
	return leaseAnchorElapsed(time.Now()).Milliseconds()
}

// leaseRequestedAt recovers the request time from an echoed renewAnchor. An
// absent, negative or non-finite echo, or one later than the frame's own
// receipt, is unusable: the caller then measures from receipt instead.
//
// The result is receivedAt moved back by the request's age, where the age is
// the monotonic time between the request and the receipt. It is NOT
// leaseAnchorBase plus the echo: that value's wall reading is "process start
// plus elapsed monotonic time", which drifts from the real wall clock by every
// clock step since the agent started (and, where the monotonic clock pauses,
// by every sleep). The deadline forwarded to a helper is that wall reading,
// read against the helper's current clock, so the drift would end sessions
// early or stretch the lease (#11840 review). Anchored to receivedAt, the wall
// reading is the clock as of receipt.
//
// The echo is whole milliseconds, rounded down from the request's elapsed
// time, so rounding never makes the recovered age shorter than the real one.
// The age is monotonic time, though: where the monotonic clock pauses in
// sleep (macOS), a sleep while the renewal was in flight counts as no time,
// and the request instant lands later by that sleep.
func leaseRequestedAt(echo *float64, receivedAt time.Time) time.Time {
	if echo == nil || math.IsNaN(*echo) || *echo < 0 {
		return time.Time{}
	}
	elapsedAtReceipt := leaseAnchorElapsed(receivedAt)
	if *echo > float64(elapsedAtReceipt.Milliseconds()) {
		return time.Time{}
	}
	age := elapsedAtReceipt - time.Duration(int64(*echo))*time.Millisecond
	return receivedAt.Add(-age)
}

// New creates a new WebSocket client
func New(cfg *Config, handler CommandHandler) *Client {
	firstWindow := defaultFirstReconnectWindow
	if cfg.FirstReconnectWindow != nil {
		firstWindow = clampFirstReconnectWindow(*cfg.FirstReconnectWindow)
		if firstWindow != *cfg.FirstReconnectWindow {
			log.Warn("first reconnect window out of range; clamped",
				"configured", *cfg.FirstReconnectWindow, "using", firstWindow)
		}
	}
	startWindow := defaultStartDialWindow
	if cfg.StartDialWindow != nil {
		startWindow = min(max(*cfg.StartDialWindow, 0), defaultStartDialWindow)
	}
	return &Client{
		firstWindow:     firstWindow,
		startWindow:     startWindow,
		config:          cfg,
		cmdHandler:      handler,
		done:            make(chan struct{}),
		sendChan:        make(chan []byte, 256),
		boundChan:       make(chan boundFrame, 2+ReconcileRequestsPerWindow),
		resultChan:      make(chan outboundResult, 256),
		binaryFrameChan: make(chan []byte, 30),
		orderedCmdChan:  make(chan Command, 512),
		resends:         newSentResultTracker(),
	}
}

// SetServerURL updates the control-plane base URL used by future WebSocket
// connection attempts after a backup server promotion.
func (c *Client) SetServerURL(u string) {
	c.serverURLMu.Lock()
	defer c.serverURLMu.Unlock()
	c.config.ServerURL = u
}

func (c *Client) serverURL() string {
	c.serverURLMu.RLock()
	defer c.serverURLMu.RUnlock()
	return c.config.ServerURL
}

// Start begins the WebSocket client
func (c *Client) Start() {
	c.runningMu.Lock()
	if c.isRunning {
		c.runningMu.Unlock()
		return
	}
	c.isRunning = true
	c.runningMu.Unlock()

	c.reconnectLoop()
}

// Stop gracefully closes the connection
func (c *Client) Stop() {
	c.stopOnce.Do(func() {
		c.runningMu.Lock()
		c.isRunning = false
		c.runningMu.Unlock()

		c.stopMu.Lock()
		close(c.done)
		c.stopMu.Unlock()
		c.closeCurrentConn(true)
		c.settleResultsAtStop()

		log.Info("client stopped")
	})
}

// settleResultsAtStop hands every result that did not go out to the outbox
// owner, and waits, but not for ever, until the owner has stored them. Called
// from Stop, once the connection is closed.
func (c *Client) settleResultsAtStop() {
	ctx, cancel := context.WithTimeout(context.Background(), stopPersistWait)
	defer cancel()

	// The write pump may hold a result it has just taken from the channel.
	c.connMu.RLock()
	writerExited := c.writerExited
	c.connMu.RUnlock()
	if writerExited != nil {
		select {
		case <-writerExited:
		case <-ctx.Done():
			log.Warn("the websocket write pump has not ended yet; a result it holds may not be stored")
		}
	}

	c.drainBufferedResultsToOutbox()
	select {
	case <-c.undelivered.Flushed():
	case <-ctx.Done():
		if n := c.undelivered.Len(); n > 0 {
			log.Error("command results were not stored in time; they are lost if the process exits before the disk answers",
				"waited", stopPersistWait.String(), "pending", n)
		}
	}
}

// drainBufferedResultsToOutbox hands every result still queued in resultChan
// to the outbox owner. Called from Stop, after done is closed: nothing will
// ever write these, and the process is usually about to exit with them (#8296).
func (c *Client) drainBufferedResultsToOutbox() {
	for {
		select {
		case res := <-c.resultChan:
			c.resends.dequeued(res.result.CommandID, res.storedGen, false)
			log.Warn("command result still queued at stop; handing it to the outbox",
				"commandId", res.result.CommandID)
			c.preserveUnattended(res.result)
		default:
			return
		}
	}
}

func (c *Client) closeCurrentConn(sendClose bool) {
	c.connMu.Lock()
	defer c.connMu.Unlock()

	if c.conn == nil {
		return
	}

	if sendClose {
		_ = c.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
			time.Now().Add(writeWait),
		)
	}
	_ = c.conn.Close()
	c.conn = nil
	c.resetConnectionCapabilities()
}

func (c *Client) currentTLSConfig() *tls.Config {
	c.tlsConfigMu.RLock()
	defer c.tlsConfigMu.RUnlock()
	return c.config.TLSConfig
}

// UpdateTLSConfig swaps the TLS config used for future dials.
func (c *Client) UpdateTLSConfig(tlsCfg *tls.Config) {
	c.tlsConfigMu.Lock()
	c.config.TLSConfig = tlsCfg
	c.tlsConfigMu.Unlock()
}

// IsConnected reports whether a live WebSocket connection is currently held.
// conn is set on a successful dial and cleared by closeCurrentConn, so this is
// "connected right now", not "has ever connected". Used by the Quick Support
// dead-man switch to detect a control plane that has gone away for good.
func (c *Client) IsConnected() bool {
	c.connMu.RLock()
	defer c.connMu.RUnlock()
	return c.conn != nil
}

// ForceReconnect closes the active connection so the reconnect loop re-dials.
// The drop is marked as agent-initiated so the loop re-dials after a short
// jittered wait instead of the server-close backoff.
func (c *Client) ForceReconnect() {
	c.connMu.RLock()
	if c.conn != nil {
		c.localClose.Store(true)
	}
	c.connMu.RUnlock()
	c.closeCurrentConn(false)
}

func (c *Client) connect() error {
	c.resetConnectionCapabilities()

	wsURL, err := c.buildWSURL()
	if err != nil {
		return fmt.Errorf("failed to build WebSocket URL: %w", err)
	}

	if c.config.AuthToken == nil || c.config.AuthToken.IsZeroed() {
		return fmt.Errorf("auth token is nil or zeroed — cannot connect")
	}

	// Warn-only (#12729): the dial below is unchanged either way.
	warnPlaintextDial(wsURL)

	dialer := c.newDialer()
	headers := http.Header{
		"Authorization": {"Bearer " + c.config.AuthToken.Reveal()},
	}
	session := c.currentSession()
	if session != "" {
		headers.Set(AgentSessionHeader, session)
	}
	// Keep the handshake response: a refused upgrade (W08 503
	// WS_UPGRADE_REFUSED, #8456; or a 429) carries Retry-After, which the
	// reconnect loop honours (#8841).
	// Tie the dial to Stop: a Stop issued mid-handshake cancels it instead of
	// waiting out HandshakeTimeout (and the ECH/DNS path before it).
	dialCtx, cancelDial := context.WithCancel(context.Background())
	defer cancelDial()
	c.stopMu.RLock()
	done := c.done // read on the caller's goroutine, under the lock Stop takes
	c.stopMu.RUnlock()
	go func() {
		select {
		case <-done:
			cancelDial()
		case <-dialCtx.Done():
		}
	}()
	var finishStartup func(bool)
	if c.BeginBackupStartup != nil {
		finishStartup = c.BeginBackupStartup(dialCtx, headers)
		if finishStartup == nil && dialCtx.Err() != nil {
			return dialCtx.Err()
		}
	}
	conn, resp, err := dialer.DialContext(dialCtx, wsURL, headers)
	if finishStartup != nil {
		finishStartup(err == nil)
	}
	if err != nil {
		// gorilla also returns the response for a 101 with malformed
		// handshake headers; that is not a refusal.
		if resp != nil && resp.StatusCode != http.StatusSwitchingProtocols {
			return fmt.Errorf("failed to connect: %w", newUpgradeRefusedError(resp, err, time.Now()))
		}
		return fmt.Errorf("failed to connect: %w", err)
	}

	if c.testHooks.beforeInstall != nil {
		c.testHooks.beforeInstall()
	}
	// Answers to frames written on an earlier socket never arrive on this one.
	c.resends.connectionReset()
	// Install only if Stop has not run, checked in the same critical section
	// Stop's closeCurrentConn takes: either Stop sees this socket and closes
	// it, or this sees Stop and discards it. The loop's stopped() check after
	// connect (#9245) stays as the second line of defence.
	c.connMu.Lock()
	if c.stopped() {
		c.connMu.Unlock()
		_ = conn.Close()
		return context.Canceled
	}
	c.conn, c.session = conn, session
	c.connStartedAt = wsClock.Now()
	c.connMu.Unlock()

	conn.SetReadLimit(maxMessageSize)
	log.Info("connected", "server", c.serverURL())
	if c.testHooks.connected != nil {
		select {
		case c.testHooks.connected <- struct{}{}:
		default:
		}
	}
	return nil
}

func (c *Client) currentSession() string {
	if c.SessionID == nil {
		return ""
	}
	return c.SessionID()
}

// ReconnectIfSessionChanged drops the connection if it was opened under another
// session than the current one, so that the server learns the new one with the
// next upgrade (#14621). Only a server that offered reconcile on it cares. It
// never waits, and reports whether it dropped the connection.
func (c *Client) ReconnectIfSessionChanged() bool {
	if !c.HasServerCapability(CommandReconcileCapability) {
		return false
	}
	current := c.currentSession()
	c.connMu.RLock()
	changed := c.conn != nil && c.session != current
	c.connMu.RUnlock()
	if changed {
		log.Info("the agent session changed; reconnecting to announce it")
		c.ForceReconnect()
	}
	return changed
}

func (c *Client) buildWSURL() (string, error) {
	serverURL, err := url.Parse(c.serverURL())
	if err != nil {
		return "", err
	}

	switch serverURL.Scheme {
	case "https":
		serverURL.Scheme = "wss"
	case "http":
		serverURL.Scheme = "ws"
	}

	serverURL.Path = fmt.Sprintf("/api/v1/agent-ws/%s/ws", c.config.AgentID)

	return serverURL.String(), nil
}

// reconnectLoop dials, runs the pumps until the connection ends, and dials
// again. Every path back to dial waits first (#8841): a failed dial waits the
// jittered exponential step (or the server's Retry-After, if longer), and a
// connection that ended waits according to who closed it and how — see
// reconnectBackoff, and quickReturn for the shorter waits while a remote desktop
// session depends on the connection. The step resets only after a connection that lasted past
// stableConnectionThreshold.
func (c *Client) reconnectLoop() {
	backoff := newReconnectBackoff(wsRand)
	backoff.firstWindow = c.firstWindow
	waits := reconnectWaits{backoff: backoff, wanted: c.QuickReconnectWanted}

	// Spread the first dial of the process (W09, #8148): a fleet restarted
	// together must not upgrade in the same second.
	if d := backoff.atStart(c.startWindow); d > 0 {
		log.Info("initial connect delayed", "delay", d)
		select {
		case <-c.done:
			return
		case <-wsClock.After(d):
		}
	}

	for {
		if c.stopped() {
			return
		}
		if !c.waitWhileParked() {
			return
		}

		var sleep time.Duration
		c.drain = drainHint{} // a hint belongs to one socket
		if err := c.connect(); err != nil {
			if c.stopped() {
				return // a dial cancelled or discarded by Stop is not a failure
			}
			if c.notePendingAssignment(err) {
				// Expected while parked: the loop top waits for assignment.
				// Entering the state logged once; no per-attempt warning.
				log.Debug("upgrade refused: device awaiting assignment")
				continue
			}
			sleep = waits.afterDialFailure(err)
			log.Warn("connection failed", "error", err.Error(), "retryIn", sleep)
		} else {
			// Stop may have run while the dial was in flight: closeCurrentConn
			// found c.conn nil then, and connect stored the new socket after.
			// Without this check readPump would sit on it for up to pongWait
			// before the loop noticed, and Stop callers (tests, shutdown) hung.
			if c.stopped() {
				c.closeCurrentConn(true)
				return
			}

			// Run read/write pumps — track how long the connection lasted
			connStart := c.connStartedAt
			pumpDone := make(chan struct{})
			writerDone := make(chan struct{})
			c.connMu.Lock()
			c.writerExited = writerDone
			c.connMu.Unlock()
			go c.writePump(pumpDone, writerDone)
			readErr := c.readPump()
			close(pumpDone)
			// Before the wait for the write pump, which can hang in a write.
			underWay := c.endDesktopInput()
			if c.OnDisconnected != nil && !c.stopped() {
				c.OnDisconnected(underWay)
			}
			<-writerDone
			c.closeCurrentConn(false)
			lasted := wsClock.Now().Sub(connStart)

			if c.stopped() {
				return
			}

			kind, code := classifyDisconnect(readErr, c.localClose.Swap(false))
			within, drained := c.takeDrainHint()
			sleep = waits.afterLoss(kind, code, lasted, within, drained)
			if drained {
				log.Info("disconnected", "kind", kind.String(), "closeCode", code,
					"connectedFor", lasted.Round(time.Second), "retryIn", sleep,
					"drainWithin", within)
			} else {
				log.Info("disconnected", "kind", kind.String(), "closeCode", code,
					"connectedFor", lasted.Round(time.Second), "retryIn", sleep)
			}
		}

		select {
		case <-c.done:
			return
		case <-wsClock.After(sleep):
		}
	}
}

// stopped reports whether Stop has run. It is the single exit signal for
// reconnectLoop (Stop closes done and clears isRunning together).
func (c *Client) stopped() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// readPump reads frames until the connection ends and returns the read error
// that ended it (a *websocket.CloseError when the peer sent a close frame).
// It returns nil when there was no connection to read, or if a panic was
// recovered; the reconnect loop treats both as an abnormal close.
func (c *Client) readPump() error {
	defer observability.Recoverer("websocket.readPump")
	c.connMu.RLock()
	conn, session := c.conn, c.session
	c.connMu.RUnlock()

	if conn == nil {
		return nil
	}

	// Kept here and not asked of the client per frame: whoever drops the
	// connection resets the client's answer while frames of it are still read.
	offer := newReconcileOffer()
	// A connection that ends without a welcome says nothing. What it brought may
	// have been noted for reconcile.
	defer offer.settle(true)
	reconcile := &ReconcileConn{client: c, conn: conn, session: session, ended: make(chan struct{})}
	defer close(reconcile.ended)

	conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		_, message, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseNormalClosure) {
				log.Warn("read error", "error", err.Error())
			}
			return err
		}

		// First, check if this is a server message (has type but no id)
		var msg struct {
			Type string `json:"type"`
			ID   string `json:"id"`
		}
		if err := json.Unmarshal(message, &msg); err != nil {
			log.Warn("failed to parse message", "error", err.Error())
			continue
		}

		// Respond to server-side application-level pings so the server
		// doesn't close the connection for pong timeout (code 4008).
		if msg.Type == "ping" {
			pong, _ := json.Marshal(map[string]any{"type": "pong", "timestamp": time.Now().UnixMilli()})
			select {
			case c.sendChan <- pong:
			default:
				log.Warn("pong dropped, send channel full")
			}
			continue
		}

		if msg.Type == "connected" {
			c.handleConnectedMessage(message, offer, reconcile)
			continue
		}

		// A server rejection of something this agent sent. Handled BEFORE the
		// id-less skip below, which used to swallow it (#3001).
		if msg.Type == "error" {
			c.handleServerErrorFrame(message)
			continue
		}

		// A command-result ack carries `commandId`, not `id`, so it would fall
		// into the id-less skip below; it clears the resend record (#7365).
		if msg.Type == "ack" {
			c.handleAckFrame(message)
			continue
		}

		// Revocation-lease answers carry no id, so they must be handled BEFORE
		// the id-less skip below (the same trap #3001 hit for server errors).
		if msg.Type == "revocation_lease" || msg.Type == "revocation_lease_revoked" ||
			msg.Type == "revocation_lease_unavailable" {
			c.handleRevocationLeaseMessage(msg.Type, message)
			continue
		}

		// Relayed viewer ICE candidates carry no id either (#9182). Older
		// agents fall through to the id-less skip below and ignore them.
		if msg.Type == "desktop_ice_candidate" {
			c.handleDesktopICECandidateMessage(message)
			continue
		}

		// A draining server's reconnect window (W09, #8148). Handled before
		// the id-less skip (the #3001 trap), and before command dispatch so
		// a drain frame is never run as a command. Agents before W09 skip it.
		if msg.Type == "drain" {
			c.handleDrainMessage(message)
			continue
		}

		// Before the id-less skip, and before the command branch: whatever such a
		// frame holds, it is not a command.
		if msg.Type == ReconcileRequestType {
			c.handleReconcileRequest(message, reconcile)
			continue
		}

		// Skip non-command messages (ack, heartbeat_ack, etc.)
		// Commands have both an ID and a type like "run_script", "list_processes", etc.
		if msg.ID == "" {
			// Server acknowledgments and other notices - not commands
			continue
		}

		var cmd Command
		if err := json.Unmarshal(message, &cmd); err != nil {
			log.Warn("failed to parse command", "error", err.Error())
			continue
		}
		cmd.AgentSession, cmd.Reconcile = session, offer

		c.dispatchCommand(cmd)
	}
}

// isOrderedCommand reports whether a command type is part of an interactive
// byte stream whose relative order is load-bearing. terminal_data frames are
// raw PTY input: executing them on independent goroutines lets the scheduler
// reorder back-to-back keystrokes and scrambles the shell (#2870 — `hostname`
// arriving as `snehoe`). The terminal lifecycle commands ride the same lane so
// data can never overtake the start that creates the session or trail the stop
// that destroys it.
func isOrderedCommand(cmdType string) bool {
	switch cmdType {
	case "terminal_start", "terminal_data", "terminal_resize", "terminal_stop":
		return true
	}
	return false
}

// defaultOrderedEnqueueTimeout is the ceiling on how long an ordered dispatch
// may stall the read pump when the ordered lane is full. The lane only fills
// when its consumer is wedged (a hung ConPTY write/stop) or 512 commands
// behind — a healthy terminal session can't get there (PTY writes are
// sub-millisecond and the API caps terminal input at an abuse ceiling per
// session, dropping the excess). Past the timeout the command is DROPPED with an error log:
// losing input to an already-broken session is strictly better than the
// alternative, which is readPump parked forever on a channel send — that
// freezes every WS-delivered command (desktop, tunnels, scripts), stops ping
// replies, and is unrecoverable even by ForceReconnect (closing the socket
// cannot release a goroutine blocked on a channel send).
const defaultOrderedEnqueueTimeout = 5 * time.Second

// dispatchCommand routes a decoded command to its execution lane: ordered
// interactive commands are serialized through orderedCmdChan (one consumer,
// FIFO), everything else keeps the concurrent per-command goroutine so a slow
// script can never head-of-line-block an unrelated command.
//
// The ordered send blocks briefly when the lane is full — backpressure in the
// spirit of SendTunnelData, but bounded, because this send runs on the shared
// readPump and stalls the entire command plane, not just one tunnel's read
// loop (see defaultOrderedEnqueueTimeout). The <-c.done arm keeps a stopped
// client from wedging the read pump at shutdown.
//
// Desktop input and tunnel data have a lane per session or tunnel instead
// (dispatchStreamCommand).
func (c *Client) dispatchCommand(cmd Command) {
	if c.dispatchStreamCommand(cmd) {
		return
	}
	if !isOrderedCommand(cmd.Type) {
		go c.processCommand(cmd)
		return
	}

	c.orderedPumpOnce.Do(func() { go c.orderedCommandPump() })

	// Fast path: lane has room (always true unless the consumer is wedged).
	select {
	case c.orderedCmdChan <- cmd:
		return
	default:
	}

	timeout := c.orderedEnqueueTimeout
	if timeout <= 0 {
		timeout = defaultOrderedEnqueueTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case c.orderedCmdChan <- cmd:
	case <-c.done:
		log.Warn("dropping ordered command, client stopped", "commandId", cmd.ID, "commandType", cmd.Type)
	case <-timer.C:
		log.Error("ordered command lane wedged, dropping command to protect the WS command plane",
			"commandId", cmd.ID, "commandType", cmd.Type, "laneDepth", len(c.orderedCmdChan))
	}
}

// orderedCommandPump is the single consumer for order-sensitive commands.
// Runs for the client lifetime (started lazily by dispatchCommand), so
// ordering holds across reconnects; exits when the client is stopped.
//
// The consume loop is restarted if a panic ever escapes processCommand
// (processCommand has its own Recoverer, so this is defense-in-depth): the
// pump is started through a sync.Once, so a dead consumer could never be
// replaced, and once the lane filled up dispatchCommand would block the read
// pump forever — a silent, permanent hang of the whole WS command plane.
// Restarting keeps the lane owned for the client lifetime no matter what.
func (c *Client) orderedCommandPump() {
	for !c.consumeOrderedCommands() {
		log.Error("ordered command pump recovered from panic, restarting consumer")
	}
	// Client stopped: drain anything still queued so shutdown-timing drops are
	// diagnosable (mirrors the Warn on the dispatch-side drop arm).
	for {
		select {
		case cmd := <-c.orderedCmdChan:
			log.Warn("dropping queued ordered command, client stopped", "commandId", cmd.ID, "commandType", cmd.Type)
		default:
			return
		}
	}
}

// consumeOrderedCommands processes ordered commands until the client stops
// (returns true) or a panic is recovered (returns false — the zero value —
// so orderedCommandPump restarts the loop).
func (c *Client) consumeOrderedCommands() (stopped bool) {
	defer observability.Recoverer("websocket.orderedCommandPump")
	for {
		select {
		case cmd := <-c.orderedCmdChan:
			c.processCommand(cmd)
		case <-c.done:
			return true
		}
	}
}

// handleConnectedMessage reads the welcome, and settles offer with it.
func (c *Client) handleConnectedMessage(raw []byte, offer *ReconcileOffer, reconcile *ReconcileConn) {
	var msg struct {
		Type         string   `json:"type"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		log.Warn("failed to parse connected message", "error", err.Error())
		return
	}

	enabled := false
	caps := make(map[string]bool, len(msg.Capabilities))
	for _, capability := range msg.Capabilities {
		caps[capability] = true
		if capability == capabilityTerminalOutputBase64 {
			enabled = true
		}
	}
	c.setTerminalOutputBase64(enabled)
	c.setServerCapabilities(caps)
	offer.settle(caps[CommandReconcileCapability])

	// The session can have changed since the dial named one, when nobody could
	// know yet whether this server cares.
	if c.ReconnectIfSessionChanged() {
		return
	}
	if offer.Offered() && reconcile.storeID == "" && c.OnReconcileOffered != nil {
		c.OnReconcileOffered(reconcile)
	}
	if c.OnConnected != nil {
		c.OnConnected()
	}
}

func (c *Client) resetConnectionCapabilities() {
	c.setTerminalOutputBase64(false)
	c.setServerCapabilities(nil)
}

func (c *Client) setTerminalOutputBase64(enabled bool) {
	c.capabilitiesMu.Lock()
	c.terminalOutputBase64 = enabled
	c.capabilitiesMu.Unlock()
}

func (c *Client) terminalOutputBase64Enabled() bool {
	c.capabilitiesMu.RLock()
	defer c.capabilitiesMu.RUnlock()
	return c.terminalOutputBase64
}

func (c *Client) setServerCapabilities(caps map[string]bool) {
	c.capabilitiesMu.Lock()
	c.serverCapabilities = caps
	c.capabilitiesMu.Unlock()
}

// HasServerCapability reports whether the server advertised the named
// capability in its most recent "connected" handshake message. Returns false
// before the first handshake and after any (re)connect until the next one
// lands — callers must not assume a capability persists across a dropped
// connection.
func (c *Client) HasServerCapability(name string) bool {
	c.capabilitiesMu.RLock()
	defer c.capabilitiesMu.RUnlock()
	return c.serverCapabilities[name]
}

const (
	tunnelDataFrame   = 0x03
	tunnelFrameHeader = 1 + 36 // the type and the tunnel id
)

// binaryWriteWait is how long the write of a frame may take. Tunnel data gets
// writeWait for each 32 KiB, so that a larger piece needs no faster uplink than
// several small ones. Every other frame gets writeWait.
func binaryWriteWait(frame []byte) time.Duration {
	const perWait = 32 << 10
	if len(frame) == 0 || frame[0] != tunnelDataFrame {
		return writeWait
	}
	return writeWait * time.Duration(1+(len(frame)-tunnelFrameHeader-1)/perWait)
}

func (c *Client) writePump(done <-chan struct{}, exited chan<- struct{}) {
	defer observability.Recoverer("websocket.writePump")
	ticker := time.NewTicker(pingPeriod)
	defer ticker.Stop()
	defer close(exited)

	for {
		select {
		case <-done:
			return
		case <-c.done:
			return

		case message := <-c.sendChan:
			c.connMu.RLock()
			conn := c.conn
			c.connMu.RUnlock()

			if conn == nil {
				continue
			}

			conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := conn.WriteMessage(websocket.TextMessage, message); err != nil {
				log.Warn("write error", "error", err.Error())
				return
			}

		case frame := <-c.boundChan:
			c.connMu.RLock()
			conn := c.conn
			c.connMu.RUnlock()

			if conn == nil || conn != frame.conn {
				log.Info("dropping a reconcile frame: its connection ended before it was written")
				continue // it means nothing on another one
			}

			_ = conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := conn.WriteMessage(websocket.TextMessage, frame.data); err != nil {
				log.Warn("reconcile write error", "error", err.Error())
				return
			}

		case res := <-c.resultChan:
			c.connMu.RLock()
			conn := c.conn
			c.connMu.RUnlock()

			c.resends.dequeued(res.result.CommandID, res.storedGen, conn != nil)
			if conn == nil {
				// Teardown gap: no live connection to write to. Hand the result
				// back to the outbox owner so the next reconnect re-delivers it
				// rather than dropping it silently. (FIX 3)
				c.preserveUnattended(res.result)
				continue
			}

			_ = conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := conn.WriteMessage(websocket.TextMessage, res.data); err != nil {
				log.Warn("result write error", "commandId", res.result.CommandID, "error", err.Error())
				// The write failed with the frame in flight; preserve the result
				// before the pump exits so the reconnect flush re-delivers it,
				// instead of losing a terminal result on a WS blip. (FIX 3)
				// Not waited for: the reconnect waits for this pump.
				c.preserveUnattended(res.result)
				return
			}

		case frame := <-c.binaryFrameChan:
			c.connMu.RLock()
			conn := c.conn
			c.connMu.RUnlock()

			if conn == nil {
				continue
			}

			_ = conn.SetWriteDeadline(time.Now().Add(binaryWriteWait(frame)))
			if err := conn.WriteMessage(websocket.BinaryMessage, frame); err != nil {
				log.Warn("binary write error", "error", err.Error())
				return
			}

		case <-ticker.C:
			c.connMu.RLock()
			conn := c.conn
			c.connMu.RUnlock()

			if conn == nil {
				continue
			}

			conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func (c *Client) processCommand(cmd Command) {
	defer observability.Recoverer("websocket.processCommand")
	// "dispatching", not "processing": the heartbeat layer logs
	// "processing command" for the same command a moment later, and the
	// identical wording read as the command being executed twice
	// (websocket + heartbeat components, same commandId — #2870's initial
	// misdiagnosis). One delivery produces exactly one of each line.
	log.Info("dispatching command", "commandId", cmd.ID, "commandType", cmd.Type)

	result := c.cmdHandler(cmd)
	result.Type = "command_result"
	result.CommandID = cmd.ID

	// #11154: another process owns this result (the Windows self_uninstall
	// helper, or for a vendor update run the next agent start, #14818). Not
	// sent, not outboxed, and not handed off: the heartbeat keeps the command's
	// journal entry for a restart to report.
	if result.Status == wire.ResultStatusHandedOff {
		log.Info("command result is reported separately; not sending one now", "commandId", cmd.ID, "commandType", cmd.Type)
		return
	}

	// A "duplicate" marker is not a result: the server's schema has no such
	// status, so it answered every one with INVALID_MESSAGE and logged it. That
	// answer names only the command id, and would be read as a rejection of the
	// real result the other delivery of this command stored (#14621).
	// Nor does it hand anything off: the other delivery may not have stored that
	// result yet.
	if result.Status == "duplicate" {
		return
	}

	// W09 (#8148, D11): with no socket held, a result queued in memory would
	// wait out the reconnect window (30 s by default, up to 300 s) or a drain
	// window (up to 600 s) AFTER OnResultHandedOff cleared its journal entry,
	// so a hard kill in between lost it. Persist it to the outbox first; the
	// next OnConnected flush delivers it. If a socket came up while the outbox
	// write ran, its flush may already have passed, so send directly too: the
	// server tolerates a duplicate terminal result. Only commands the owner
	// marks durable take this path (PersistResultWhileDisconnected); direct
	// SendResult callers (tunnel, clipboard and desktop notices) keep
	// buffering.
	if c.OnResultWriteFailed != nil &&
		c.PersistResultWhileDisconnected != nil && c.PersistResultWhileDisconnected(cmd) &&
		!c.IsConnected() && !c.stopped() {
		log.Info("command result held for reconnect; persisting to the outbox", "commandId", cmd.ID)
		<-c.preserve(result)
		if c.IsConnected() {
			if err := c.SendResult(result); err != nil {
				log.Warn("direct send after outbox persist failed; the outbox keeps it",
					"commandId", cmd.ID, "error", err.Error())
			}
		}
		if c.OnResultHandedOff != nil {
			c.OnResultHandedOff(result)
		}
		return
	}

	if err := c.SendResult(result); err != nil {
		// Most often "client is stopped": a long command (install_patches
		// mid-WUA) that outlives the shutdown drain finishes after the client
		// is torn down. Logging alone dropped the terminal result and left the
		// server row in `sent` until the reaper (#8296); the outbox resends it
		// on the next connect.
		log.Error("failed to send command result; handing it to the outbox",
			"commandId", cmd.ID, "error", err.Error())
		if isOrderedCommand(cmd.Type) {
			// Waiting would hold up the lane, and through it the read pump.
			// These commands have no journal entry the hand-off could clear.
			c.preserveUnattended(result)
		} else {
			<-c.preserve(result)
		}
	}
	if c.OnResultHandedOff != nil {
		c.OnResultHandedOff(result)
	}
}

// EncodeResultForWire returns the exact bytes sent to the server for result,
// and the result they encode: a body that cannot be encoded, or is over the
// server's budget, is replaced by a marker so the terminal status survives.
func EncodeResultForWire(result CommandResult) (CommandResult, []byte, error) {
	data, err := json.Marshal(result)
	switch {
	case err != nil:
		// The body is the ONLY field that can fail to encode — every other
		// field on CommandResult is a string or an int — so an encoding error
		// means the body is at fault and dropping it is both sufficient and
		// correct. Returning here instead would lose the terminal status to an
		// unencodable detail field (a NaN in a metrics map is enough), which is
		// precisely the trade #3001 exists to prevent: detail is expendable,
		// the terminal status is not.
		bounded, dropped := boundResultFieldForServer(result)
		if !dropped {
			// No body to drop, so the failure is something this cannot repair.
			return result, nil, fmt.Errorf("failed to marshal result: %w", err)
		}
		result = bounded
		if data, err = json.Marshal(result); err != nil {
			return result, nil, fmt.Errorf("failed to marshal result after dropping its body: %w", err)
		}

	case len(data) > wire.CommandResultBudget:
		// Only pay for the precise per-field measurement once the whole frame
		// is over the budget — the `result` field's encoded bytes are a subset
		// of the frame's, so a frame under the budget cannot contain a field
		// over it.
		if bounded, dropped := boundResultFieldForServer(result); dropped {
			result = bounded
			if data, err = json.Marshal(result); err != nil {
				return result, nil, fmt.Errorf("failed to marshal bounded result: %w", err)
			}
		}
	}
	return result, data, nil
}

// SendResult sends a command result back to the server.
//
// Command results travel on the dedicated resultChan (not the generic
// sendChan) so writePump can preserve them via OnResultWriteFailed if the
// write is dropped. A nil return means the result was accepted into the
// channel — NOT that it reached the wire; the pump completes delivery and
// re-persists it on failure.
func (c *Client) SendResult(result CommandResult) error {
	return c.sendResult(result, false)
}

// ReplayResult is SendResult for a result its owner keeps until it is
// acknowledged. It sends nothing, and returns nil, while a frame with that
// stored result is queued or awaits its answer on the current connection.
func (c *Client) ReplayResult(result CommandResult) error {
	return c.sendResult(result, true)
}

func (c *Client) sendResult(result CommandResult, replay bool) error {
	result, data, err := EncodeResultForWire(result)
	if err != nil {
		return err
	}

	// The frame carries the generation of the stored result it was made from,
	// so its ack can settle that content and no other.
	var gen uint64
	if c.StoredResult != nil {
		gen = c.StoredResult(result, data)
	}
	if replay && c.resends.onItsWay(result.CommandID, gen) {
		return nil
	}

	// Recorded so a RESULT_PROCESSING_FAILED answer can be resent (#7365) —
	// BEFORE the enqueue, so the server's answer can never outrun the record.
	// A record this call created is rolled back if the result is not queued.
	created := c.resends.record(result, len(data), gen)

	// Held across the stopped check AND the enqueue so Stop cannot close done
	// in between and then drain resultChan before this result lands in it
	// (#8296). The enqueue below never blocks, so neither does Stop.
	c.stopMu.RLock()
	defer c.stopMu.RUnlock()

	// Checked first: with buffer space free, the select below picks between a
	// ready send and a closed done at random, and a result accepted into the
	// channel of a stopped client is never written — while SendResult reports
	// success, so the caller never falls back to the outbox.
	select {
	case <-c.done:
		c.resends.refused(result.CommandID, created)
		return fmt.Errorf("client is stopped")
	default:
	}

	select {
	case c.resultChan <- outboundResult{data: data, result: result, storedGen: gen}:
		return nil
	case <-c.done:
		c.resends.refused(result.CommandID, created)
		return fmt.Errorf("client is stopped")
	default:
		c.resends.refused(result.CommandID, created)
		return fmt.Errorf("send channel is full")
	}
}

// resultOmittedMarker is the body substituted for an oversize `result`. The
// key is deliberately distinctive so it can be grepped for in stored command
// results and correlated with the agent-side error log.
const resultOmittedMarker = "_breezeResultOmitted"

// boundResultFieldForServer replaces an oversize `result` body with a small
// marker describing what was dropped, returning the bounded result and whether
// any change was made.
//
// This is the LAST line of defence for #3001, and it is deliberately generic
// rather than backup-specific. The server rejects a command_result whose
// `result` field exceeds wire.MaxCommandResultBytes, and it rejects the WHOLE
// message when it does — status, exit code and error text included. So an
// oversize body did not merely lose its detail: it lost the fact that the
// command had finished at all, leaving the server to reap a job that had
// succeeded. Every command type shares that exposure (software inventory,
// patch scans, filesystem analysis are all `result` bodies that scale with the
// endpoint), not just backups.
//
// Trading the body for a marker is therefore always the right trade: losing
// the detail is bad, losing the terminal status is far worse.
//
// Producers should still bound their own payloads intelligently — the backup
// helper's tiers keep the snapshot identity and counters, which this cannot —
// so reaching here at all means a producer's own bounding was missing or wrong,
// and it logs at error accordingly.
func boundResultFieldForServer(result CommandResult) (CommandResult, bool) {
	if result.Result == nil {
		return result, false
	}
	encoded, err := json.Marshal(result.Result)
	if err != nil {
		log.Error("command result body cannot be marshalled; sending the terminal status without it",
			"commandId", result.CommandID,
			"status", result.Status,
			"error", err.Error(),
		)
		result.Result = map[string]any{
			resultOmittedMarker: true,
			"reason":            "result body could not be encoded",
		}
		return result, true
	}
	// Measured against the BUDGET, not the bare cap. The server does not check
	// these bytes: it re-encodes with JSON.stringify after JSON.parse and checks
	// the result of that, so Go's count is a close proxy but not the same
	// number. Spending the headroom here is nearly free — it drops a body only
	// in the narrow band just under the cap, and the terminal status still
	// lands — whereas being wrong by one byte costs the entire message. For
	// every command type other than backup this is the only guard there is.
	if len(encoded) <= wire.CommandResultBudget {
		return result, false
	}

	log.Error("command result body exceeds the server's result budget and was dropped to preserve the terminal status",
		"commandId", result.CommandID,
		"status", result.Status,
		"resultBytes", len(encoded),
		"budgetBytes", wire.CommandResultBudget,
		"limitBytes", wire.MaxCommandResultBytes,
	)
	result.Result = map[string]any{
		resultOmittedMarker: true,
		"reason":            "result body exceeded the server's command_result size limit",
		"originalBytes":     len(encoded),
		"limitBytes":        wire.MaxCommandResultBytes,
	}
	return result, true
}

// logServerErrorFrame surfaces a server-side rejection of something this agent
// sent.
//
// Before #3001 these frames were discarded by the `msg.ID == ""` skip below,
// which is why a rejected terminal backup result produced NO agent-side trace
// whatsoever — the write succeeded, so every send path reported success, and
// the server's explanation was thrown away on arrival. An operator comparing
// agent and server logs saw a result that left the endpoint and never landed,
// with nothing anywhere naming a cause.
//
// It returns the parsed frame; ok is false when the frame could not be parsed.
func logServerErrorFrame(raw []byte) (frame serverErrorFrame, ok bool) {
	if err := json.Unmarshal(raw, &frame); err != nil {
		log.Error("server rejected a message and the error frame could not be parsed",
			"error", err.Error())
		return serverErrorFrame{}, false
	}
	// Bounded so a verbose `details` array cannot flood the agent log.
	details := string(frame.Details)
	if len(details) > 2048 {
		details = details[:2048] + "…(truncated)"
	}
	log.Error("server rejected a message sent by this agent",
		"code", frame.Code,
		"serverMessage", frame.Message,
		"rejectedType", frame.MessageType,
		"commandId", frame.CommandID,
		"details", details,
	)
	return frame, true
}

// serverErrorFrame is the server's rejection frame, as built by
// buildAgentMessageRejection and buildResultProcessingFailedFrame in
// apps/api/src/routes/agentWs.ts.
type serverErrorFrame struct {
	Code        string          `json:"code"`
	Message     string          `json:"message"`
	MessageType string          `json:"messageType"`
	CommandID   string          `json:"commandId"`
	Details     json.RawMessage `json:"details"`
}

const (
	// stopPersistWait bounds how long Stop waits for the owner to store the
	// results it was handed. It has to fit the agent's shutdown stage for this
	// client (websocketStopBudget in agentapp).
	stopPersistWait = 2 * time.Second
	// maxUndelivered bounds the results waiting to be stored while the owner's
	// disk does not answer: all that Stop can hand over, and as much again.
	maxUndelivered = 512
)

// preserve hands a command result that did not go out back to the outbox owner
// (if one is registered), so it can be persisted for redelivery on the next
// reconnect. The returned channel closes once the owner is done with it. All
// calls go through one queue: an id can have two results, and the one handed
// over last must also be stored last.
func (c *Client) preserve(result CommandResult) <-chan struct{} {
	done := make(chan struct{})
	if c.OnResultWriteFailed == nil {
		close(done)
		return done
	}
	c.undelivered.Add(func() {
		defer close(done)
		c.OnResultWriteFailed(result)
	})
	return done
}

// preserveUnattended is preserve for a caller that must not wait for a disk: the
// pumps, Stop, and what they depend on.
func (c *Client) preserveUnattended(result CommandResult) {
	if c.OnResultWriteFailed != nil && c.undelivered.Len() >= maxUndelivered {
		log.Error("too many command results wait to be stored; not keeping an undelivered one",
			"commandId", result.CommandID, "status", result.Status)
		return
	}
	c.preserve(result)
}

// UndeliveredStored returns a channel that closes when every result handed to
// OnResultWriteFailed so far has been dealt with. A replay waits for it: a
// result whose write failed on the previous connection may still be on its way
// to the disk when the next one is up.
func (c *Client) UndeliveredStored() <-chan struct{} {
	return c.undelivered.Flushed()
}

// SendDesktopFrame sends a binary JPEG frame to the server.
// Format: [0x02][36-byte sessionId UTF-8][JPEG data]
// Non-blocking: drops frame if channel is full.
func (c *Client) SendDesktopFrame(sessionId string, data []byte) error {
	// Build binary message: 1 byte type + 36 byte session ID + frame data
	msg := make([]byte, 1+36+len(data))
	msg[0] = 0x02
	copy(msg[1:37], []byte(sessionId))
	copy(msg[37:], data)

	select {
	case c.binaryFrameChan <- msg:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("frame channel full, dropping frame")
	}
}

// BinaryFrameChanStats returns the current depth and capacity of the binary
// frame send channel (used for tunnel data). A full channel stalls
// SendTunnelData, which blocks the tunnel read loop and produces one-directional
// freezes where input still works but server-side bytes stop flowing.
func (c *Client) BinaryFrameChanStats() (length, capacity int) {
	return len(c.binaryFrameChan), cap(c.binaryFrameChan)
}

// ErrTunnelClosed is returned for tunnel data that was not sent because its
// tunnel was closed.
var ErrTunnelClosed = errors.New("tunnel is closed")

// SendTunnelData sends binary tunnel data to the server.
// Format: [0x03][36-byte tunnelId UTF-8][payload]
//
// Unlike WebRTC frames, tunnel data is a bidirectional byte stream and dropped
// chunks corrupt the underlying protocol (VNC, proxy, etc.). This call BLOCKS
// when the send channel is full, which naturally pushes back on the TCP read
// loop and lets the OS's TCP flow control throttle the remote end. It gives up
// with ErrTunnelClosed once closed is closed.
func (c *Client) SendTunnelData(tunnelId string, data []byte, closed <-chan struct{}) error {
	select {
	case <-closed: // do not leave it to chance when there is room as well
		return ErrTunnelClosed
	default:
	}
	msg := make([]byte, tunnelFrameHeader+len(data))
	msg[0] = tunnelDataFrame
	copy(msg[1:37], []byte(tunnelId))
	copy(msg[37:], data)

	select {
	case c.binaryFrameChan <- msg:
		return nil
	case <-closed:
		return ErrTunnelClosed
	case <-c.done:
		return fmt.Errorf("client is stopped")
	}
}

// SendPatchProgress sends a patch download/install progress event to the server.
// Non-blocking: drops if send channel is full.
func (c *Client) SendPatchProgress(commandID string, event any) error {
	msg := map[string]any{
		"type":      "patch_progress",
		"commandId": commandID,
		"progress":  event,
	}
	msgBytes, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal patch progress: %w", err)
	}

	select {
	case c.sendChan <- msgBytes:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping progress")
	}
}

// CommandProgressCapability is the server capability (advertised in the
// "connected" handshake) that gates SendCommandProgress. Must match
// COMMAND_PROGRESS_CAPABILITY / AGENT_WS_CAPABILITIES in the API (#3578).
const CommandProgressCapability = "command_progress"

// ErrServerLacksCapability is returned when a frame was not sent because the
// connected server did not advertise support for it.
var ErrServerLacksCapability = errors.New("server does not advertise this capability")

// SendCommandProgress reports the in-flight stage of a command the agent is
// executing (#3578) — e.g. "downloading" then "installing" for a software
// install — so the server can show more than "Pending" for a long command.
//
// Advisory and fire-and-forget: no ack, never blocks (drops when the send
// channel is full), and sends nothing to a server that did not advertise
// CommandProgressCapability, since an older server rejects the unknown frame
// type with an error frame.
func (c *Client) SendCommandProgress(commandID, stage string) error {
	if !c.HasServerCapability(CommandProgressCapability) {
		return ErrServerLacksCapability
	}
	msgBytes, err := json.Marshal(map[string]any{
		"type":      "command_progress",
		"commandId": commandID,
		"stage":     stage,
	})
	if err != nil {
		return fmt.Errorf("failed to marshal command progress: %w", err)
	}

	select {
	case c.sendChan <- msgBytes:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping command progress")
	}
}

// SendUpdateStatus notifies the server that a self-update is about to start.
// Non-blocking: drops if send channel is full.
func (c *Client) SendUpdateStatus(targetVersion string) error {
	msg := map[string]any{
		"type":          "update_status",
		"targetVersion": targetVersion,
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal update_status: %w", err)
	}

	select {
	case c.sendChan <- data:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping update_status")
	}
}

// SendVerificationProgress sends a backup verification progress event to the server.
// Non-blocking: drops if send channel is full.
func (c *Client) SendVerificationProgress(commandID string, event any) error {
	msg := map[string]any{
		"type":      "verification_progress",
		"commandId": commandID,
		"progress":  event,
	}
	msgBytes, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal verification progress: %w", err)
	}

	select {
	case c.sendChan <- msgBytes:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping progress")
	}
}

// SendBackupProgress sends a backup restore/operation progress event to the server.
// Non-blocking: drops if send channel is full.
func (c *Client) SendBackupProgress(commandID string, event any) error {
	msg := map[string]any{
		"type":      "backup_progress",
		"commandId": commandID,
		"progress":  event,
	}
	msgBytes, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal backup progress: %w", err)
	}

	select {
	case c.sendChan <- msgBytes:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping progress")
	}
}

// SendTerminalOutput sends terminal output data to the server.
// When the server advertises terminal_output_base64 in its connected handshake,
// output is base64-encoded so non-UTF-8 console bytes are not corrupted by JSON.
func (c *Client) SendTerminalOutput(sessionId string, data []byte) error {
	msg := map[string]any{
		"type":      "terminal_output",
		"sessionId": sessionId,
	}
	if c.terminalOutputBase64Enabled() {
		msg["data"] = base64.StdEncoding.EncodeToString(data)
		msg["encoding"] = "base64"
	} else {
		msg["data"] = string(data)
	}
	msgBytes, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("failed to marshal terminal output: %w", err)
	}

	timer := time.NewTimer(terminalOutputEnqueueTimeout)
	defer timer.Stop()

	select {
	case c.sendChan <- msgBytes:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	case <-timer.C:
		return fmt.Errorf("timed out waiting for terminal output queue")
	}
}

// optionalNumber is an optional JSON number that never fails a decode: null,
// a missing key or a non-number (a string, object, array or bool) all read as
// absent. Use it only for fields whose absence has a safe fallback.
type optionalNumber struct {
	value float64
	set   bool
}

func (n *optionalNumber) UnmarshalJSON(b []byte) error {
	var v float64
	if string(b) != "null" && json.Unmarshal(b, &v) == nil {
		n.value, n.set = v, true
	} else {
		*n = optionalNumber{}
	}
	return nil
}

// ptr is the value, or nil when absent.
func (n optionalNumber) ptr() *float64 {
	if !n.set {
		return nil
	}
	return &n.value
}

// handleRevocationLeaseMessage decodes a revocation-lease answer and hands it to
// the registered hook. A malformed frame is dropped with a log rather than
// treated as a revocation: only an explicit `revocation_lease_revoked` stops a
// session, so a decode bug can never disconnect the fleet.
func (c *Client) handleRevocationLeaseMessage(msgType string, raw []byte) {
	receivedAt := time.Now()
	var frame struct {
		SessionID    string  `json:"sessionId"`
		Reason       string  `json:"reason"`
		ExpiresAt    float64 `json:"expiresAt"`
		HardDeadline float64 `json:"hardDeadline"`
		// The #11840 additions are optional and lenient: a malformed value
		// reads as absent (the absolute fields above then govern) instead of
		// failing the decode and dropping a renewal.
		ExpiresInMs      optionalNumber `json:"expiresInMs"`
		HardDeadlineInMs optionalNumber `json:"hardDeadlineInMs"`
		// RenewAnchor is the server's echo of the value this agent sent on
		// the request. 0 is a valid anchor, so absence is tracked apart.
		RenewAnchor optionalNumber `json:"renewAnchor"`
		// Fence fields. Generations are STRINGS on the wire: they are
		// bigint on the server and would round above 2^53 through a float.
		StartGeneration    string `json:"startGeneration"`
		TerminationPhase   string `json:"terminationPhase"`
		TerminalGeneration string `json:"terminalGeneration"`
		SyncNonce          string `json:"syncNonce"`
	}
	if err := json.Unmarshal(raw, &frame); err != nil || frame.SessionID == "" {
		log.Warn("failed to parse revocation lease frame", "type", msgType)
		return
	}
	if c.OnRevocationLease == nil {
		return
	}
	c.OnRevocationLease(RevocationLeaseMessage{
		SessionID:          frame.SessionID,
		Revoked:            msgType == "revocation_lease_revoked",
		Unavailable:        msgType == "revocation_lease_unavailable",
		Reason:             frame.Reason,
		ExpiresAtUnixMs:    int64(frame.ExpiresAt),
		HardDeadlineUnixMs: int64(frame.HardDeadline),
		ExpiresInMs:        wire.JSONMillis(frame.ExpiresInMs.value),
		HardDeadlineInMs:   wire.JSONMillis(frame.HardDeadlineInMs.value),
		ReceivedAt:         receivedAt,
		RequestedAt:        leaseRequestedAt(frame.RenewAnchor.ptr(), receivedAt),
		StartGeneration:    frame.StartGeneration,
		TerminationPhase:   frame.TerminationPhase,
		TerminalGeneration: frame.TerminalGeneration,
		SyncNonce:          frame.SyncNonce,
	})
}

// SendRevocationLeaseRenew asks the server to revalidate and extend a desktop
// session's revocation lease. Non-blocking: a full send channel drops the
// request, which is safe — the next tick asks again, and a control plane that
// stays unreachable is exactly what the grace window covers.
func (c *Client) SendRevocationLeaseRenew(sessionID string) error {
	return c.SendRevocationLeaseRenewWithNonce(sessionID, "")
}

// SendRevocationLeaseRenewWithNonce is the same request carrying a correlator
// the server echoes on its answer. Used by the fence resync, where an
// answer to an EARLIER renewal must not be mistaken for this one's.
func (c *Client) SendRevocationLeaseRenewWithNonce(sessionID, nonce string) error {
	payload := map[string]any{
		"type":      "revocation_lease_renew",
		"sessionId": sessionID,
		// Echoed on the answer, so the agent can measure the renewed lease
		// from when it asked rather than from when the answer arrived
		// (#11840). Stamped before queueing: an earlier anchor only makes the
		// lease shorter. An older API strips the unknown key.
		"renewAnchor": leaseAnchorNow(),
	}
	if nonce != "" {
		payload["syncNonce"] = nonce
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("failed to marshal revocation_lease_renew: %w", err)
	}
	select {
	case c.sendChan <- data:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel full, dropping revocation_lease_renew")
	}
}

// newDialer builds the WebSocket dialer. The TLS handshake goes through the
// shared ECH dialer (plain-first; ECH only after the filter signature, with
// plain as the in-dial fallback); gorilla passes
// no NextProtos and the dialer sets ServerName itself. gorilla v1.5.3 uses
// NetDialTLSContext for every wss dial, even when a Proxy is configured, so it
// never handshakes with TLSClientConfig; the field is kept only for parity
// with the HTTP clients and as documentation. No Proxy is set here: one would
// wrap NetDialTLSContext, and the ECH dialer would then run its TLS handshake
// with the proxy rather than the control plane. HandshakeTimeout bounds TCP +
// TLS + upgrade, and the ECH dialer caps its attempt so the plain fallback
// fits in the budget.
func (c *Client) newDialer() websocket.Dialer {
	tlsCfg := c.currentTLSConfig()
	return websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		TLSClientConfig:  tlsCfg,
		// Last-known-good DNS cache (#2288) — TCP dial layer only; the TLS
		// handshake still verifies the URL hostname.
		NetDialContext:    netcache.Shared().DialContext,
		NetDialTLSContext: ech.Shared().DialTLS(tlsCfg, nil),
	}
}
