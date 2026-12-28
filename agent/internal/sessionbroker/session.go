package sessionbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

var log = logging.L("sessionbroker")

type pendingResponse struct {
	restore      *restoreWait // updated under s.mu by matching progress
	ch           chan *ipc.Envelope
	expectedType string
	validate     func(*ipc.Envelope) error
	// discard marks a tombstone left by sendCommandAbandoningLateReply: the
	// sender stopped waiting at abandonedAt, so HandleResponse consumes a
	// late reply (keeping it from being forwarded as unsolicited) and drops
	// the entry. A tombstone has no ch.
	discard     bool
	abandonedAt time.Time
	// cmdType is the command this registration answers, recorded by
	// startCommand for the Linux desktop helper's inbound filter.
	cmdType string
}

// Session represents a connected user helper with verified identity.
type Session struct {
	UID         uint32 // Numeric UID (0 on Windows; kept for logging/compat)
	IdentityKey string // Platform identity: UID string on Unix, SID on Windows
	// Username is the name of the account the helper's verified identity
	// belongs to, resolved by the broker (see account_identity.go); "" when
	// it could not be resolved.
	Username      string
	DisplayEnv    string
	SessionID     string
	PID           int // OS process ID of the helper process
	Capabilities  *ipc.Capabilities
	TCCStatus     *ipc.TCCStatus
	AllowedScopes []string
	WinSessionID  string // Windows session ID string (e.g., "1", "2") for targeting
	// WinSessionVerified is true when WinSessionID came from the kernel (the
	// peer PID's session) rather than the helper's self-report. Caller
	// verification (#6354) only targets verified sessions on Windows.
	WinSessionVerified bool
	HelperRole         ipc.HelperRole // "system" or "user" — determines scopes and capabilities
	BinaryKind         string
	DesktopContext     string
	// LinuxDesktop is the spawn-ticket binding of an admitted Linux
	// per-session desktop helper (#12117), nil for every other helper. Set
	// once before the session is registered and read-only afterwards.
	LinuxDesktop *LinuxDesktopBinding
	// linuxInbound filters what this helper may send, and
	// linuxCaptureAuthorized is root's decision on its capture claim. Both
	// are set with LinuxDesktop by enableLinuxDesktopInbound; nil otherwise.
	linuxInbound           *linuxDesktopInboundState
	linuxCaptureAuthorized func() bool
	// linuxDesktopOrigin is the per-uid endpoint this session was admitted
	// on (#12117), nil for the shared socket. Set once before registration.
	linuxDesktopOrigin *linuxDesktopListener
	// PrincipalTokenProtocolVersion is negotiated at auth for Assist sessions.
	PrincipalTokenProtocolVersion int

	// ConsentProtocolVersion is the consent prompt exchange this helper
	// advertised at auth (ipc.ConsentProtocolVersion), 0 for version 1. Set
	// once at auth by consentProtocolFromAuth, never changed afterwards.
	ConsentProtocolVersion int
	// SupportsTargetedPamDismiss is true when this SYSTEM helper advertised it
	// can dismiss one specific consent.exe (ipc.PamDismissConsentRequest.Instance).
	// Set once at auth by targetedPamDismissFromAuth, never changed afterwards.
	SupportsTargetedPamDismiss bool
	// SupportsPamDialogClose is true when this SYSTEM helper advertised it
	// honours pam_close_dialog (#10370). Set once at auth by
	// pamDialogCloseFromAuth, never changed afterwards.
	SupportsPamDialogClose bool
	ConnectedAt            time.Time
	LastSeen               time.Time

	conn    *ipc.Conn
	mu      sync.Mutex
	done    chan struct{}
	closed  bool
	pending map[string]pendingResponse // command ID -> response channel + expected response type
	// replacing is set from the moment this helper's replacement is accepted
	// (session_replace.go). Guarded by mu.
	replacing bool

	// lastPongAt is when the most recent pong arrived from the helper in
	// response to a broker-initiated keepalive ping. Read/written atomically
	// so the keepalive goroutine doesn't need s.mu. It holds a time.Time, not
	// a UnixNano, so the value keeps its monotonic clock reading: a wall-clock
	// step (an NTP correction after resume, a manual clock change) must not
	// age a pong by itself (#11044). A fresh pointer per pong also lets the
	// keepalive loop see that a pong arrived by pointer comparison.
	lastPongAt atomic.Pointer[time.Time]

	// clock, when non-nil, replaces time.Now for keepalive bookkeeping (pong
	// times and the keepalive loop's tick gaps). Tests set it before the
	// keepalive goroutine starts to drive a fake clock; nil in production.
	clock func() time.Time

	// closeReason is set by CloseWithReason when that call is the one that
	// closes the session (under mu, with closed), so the teardown can report
	// what happened instead of guessing (#11044). Nil for any other close.
	closeReason atomic.Pointer[string]
	// connSerial tells this connection apart from any other, also one with
	// the same SessionID; see ConnSerial.
	connSerial atomic.Uint64

	// backupHelperExited closes once the backup helper process behind this
	// session has exited and been reaped (#12193). ClearBackupSession sets it;
	// nil when the agent tracked no process for the session. Guarded by the
	// broker's backup.mu.
	backupHelperExited <-chan struct{}

	// backupHelperStopSignalled is set when the backup helper announced, ahead
	// of its exit, that it is stopping on a shutdown signal (#13804; see
	// backupHelperStoppingType). Read when its session ends.
	backupHelperStopSignalled atomic.Bool

	// Retired seeds still belong to this session until its final frames and
	// disconnect have been processed, even if a replacement has connected.
	// Protected by backupHelper.mu.
	retiredSeeds map[string]*backupRun

	broker      *Broker
	peerProcess *ownedPeerProcessRef

	// accountIdentity is the kernel-verified identity of the helper's
	// account (SID on Windows, UID elsewhere), without the per-session
	// admission suffix IdentityKey may carry. Set once at auth.
	accountIdentity string

	// Prompt host advertisement (#10190), set once at auth by
	// applyAuthAdvertisements and never changed afterwards: the clamped
	// prompt protocol, the granted "<kind>@<n>" entries, and the renderer
	// build version. Read through PromptProtocol / PromptKindAds /
	// PromptKindVersion / RendererVersion.
	promptIdentityVersion int // branding fields accepted by this renderer
	promptProtocol        int
	promptKinds           []string
	rendererVersion       string
	// uiLocale is the UI language the helper probed (AuthRequest.UILocale,
	// sanitized by uiLocaleFromAuth); set once at auth, read through UILocale.
	uiLocale string
	// agentHandlesTCCNotice is what this session's auth response told the
	// helper (AuthResponse.AgentHandlesTCCNotice, #10190 W04): the agent
	// shows the macOS permission notice from this helper's tcc_status.
	agentHandlesTCCNotice atomic.Bool
	// tccForward orders this session's tcc_status reports to the agent's
	// handler (tcc_notice.go).
	tccForward tccForwardQueue

	// helperLog caps relayed helper_log records (#9266); see helperLogLimiter.
	helperLogOnce sync.Once
	helperLog     *ipc.HelperLogCap
}

// NewSession creates a new session for a verified user helper connection.
func NewSession(conn *ipc.Conn, uid uint32, identityKey, username, displayEnv, sessionID string, scopes []string) *Session {
	s := &Session{
		UID:           uid,
		IdentityKey:   identityKey,
		Username:      username,
		DisplayEnv:    displayEnv,
		SessionID:     sessionID,
		AllowedScopes: scopes,
		ConnectedAt:   time.Now(),
		LastSeen:      time.Now(),
		conn:          conn,
		done:          make(chan struct{}),
		pending:       make(map[string]pendingResponse),
	}
	// Seed so NotePong is not needed before the first ping fires.
	s.NotePong()
	return s
}

// now is the session's keepalive clock: time.Now unless a test installed one.
func (s *Session) now() time.Time {
	if s.clock != nil {
		return s.clock()
	}
	return time.Now()
}

// NotePong records that a keepalive pong has just been received.
func (s *Session) NotePong() {
	at := s.now()
	s.lastPongAt.Store(&at)
}

// lastPong returns the record of the most recent pong, or nil for a session
// that was never seeded (struct-literal test sessions). Each NotePong stores a
// new pointer, so two reads that return the same pointer saw no pong between.
func (s *Session) lastPong() *time.Time {
	return s.lastPongAt.Load()
}

// CloseReason returns why the agent itself closed this session, or "" when
// it was closed for any other reason (the helper hung up, shutdown, reaper).
func (s *Session) CloseReason() string {
	if r := s.closeReason.Load(); r != nil {
		return *r
	}
	return ""
}

// connSerials hands out ConnSerial values.
var connSerials atomic.Uint64

// ConnSerial is a nonzero number unique to this connection in this agent
// process. A helper that reconnects keeps its SessionID, so the prompt host
// uses this to tell a late notice for the old connection from the new one
// (#12808).
func (s *Session) ConnSerial() uint64 {
	if v := s.connSerial.Load(); v != 0 {
		return v
	}
	s.connSerial.CompareAndSwap(0, connSerials.Add(1))
	return s.connSerial.Load()
}

// LastPongAge returns how long it has been since the helper last responded
// to a broker-initiated keepalive ping.
func (s *Session) LastPongAge() time.Duration {
	t := s.lastPong()
	if t == nil {
		return 0
	}
	return s.now().Sub(*t)
}

// Done returns the channel that is closed when the session is Close()d.
// Used by the broker's keepalive goroutine to exit on disconnect.
func (s *Session) Done() <-chan struct{} {
	return s.done
}

// IsClosed reports whether Close has been called on the session.
func (s *Session) IsClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// ErrDuplicateCommand is returned when SendCommand is called with an id that
// already has an in-flight pending response. Callers must serialize or use
// distinct ids; the previous behavior of silently overwriting the map entry
// orphaned the first caller's channel (30s timeout) and mis-routed the helper's
// response.
var ErrDuplicateCommand = fmt.Errorf("duplicate in-flight command id")

// SendCommand sends a command to the user helper and waits for a response.
// Returns the response envelope or an error if the timeout is reached.
func (s *Session) SendCommand(id, cmdType string, payload any, timeout time.Duration) (*ipc.Envelope, error) {
	wait, err := s.startCommand(id, cmdType, payload)
	if err != nil {
		return nil, err
	}
	return wait(timeout)
}

// startCommand registers the pending response for id, sends the command, and
// returns a function that waits for the correlated reply. The send happens
// before startCommand returns, so a caller that waits on another goroutine
// keeps the same on-the-wire ordering as a synchronous SendCommand. The
// returned wait must be called exactly once: it is what removes the pending
// entry. On error nothing is left registered.
func (s *Session) startCommand(id, cmdType string, payload any) (func(timeout time.Duration) (*ipc.Envelope, error), error) {
	return s.startCommandWithRestore(id, cmdType, payload, nil)
}

func (s *Session) startCommandWithRestore(id, cmdType string, payload any, restore *restoreWait) (func(time.Duration) (*ipc.Envelope, error), error) {
	ch := make(chan *ipc.Envelope, 1)
	s.mu.Lock()
	if err := s.refusesWorkLocked(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if _, exists := s.pending[id]; exists {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q (session %q)", ErrDuplicateCommand, id, s.SessionID)
	}
	s.pending[id] = pendingResponse{
		restore:      restore,
		ch:           ch,
		expectedType: expectedResponseType(cmdType),
		validate:     responseValidator(cmdType, payload),
		cmdType:      cmdType,
	}
	done := s.done
	s.mu.Unlock()

	s.noteLinuxDesktopCommand(cmdType, payload)
	if err := s.conn.SendTyped(id, cmdType, payload); err != nil {
		s.releasePending(id, ch)
		return nil, err
	}

	return func(timeout time.Duration) (*ipc.Envelope, error) {
		defer s.releasePending(id, ch)
		if restore != nil {
			return s.awaitRestore(id, ch, done, timeout, restore)
		}
		return awaitResponse(ch, done, timeout)
	}, nil
}

// awaitResponse waits for the reply registered by startCommand.
func awaitResponse(ch chan *ipc.Envelope, done <-chan struct{}, timeout time.Duration) (*ipc.Envelope, error) {
	select {
	case resp, ok := <-ch:
		if !ok || resp == nil {
			return nil, fmt.Errorf("session closed while waiting for response")
		}
		return resp, nil
	case <-done:
		if resp := deliveredResponse(ch); resp != nil {
			return resp, nil
		}
		return nil, fmt.Errorf("session closed while waiting for response")
	case <-time.After(timeout):
		return nil, ErrCommandTimeout
	}
}

// sendCommandWithQuiescence sends a command while retaining its response
// registration after a timeout or transport error. The returned channel is
// non-nil only when execution is uncertain.
//
// The channel carries the RESULT rather than a bare completion signal:
//
//   - a correlated helper response arrived -> the envelope is sent, then the
//     channel closes. The command is proven finished, and the envelope says
//     whether it actually SUCCEEDED.
//   - the session died first -> the channel closes with nothing sent.
//     Execution is unproven: the helper goroutine may still be running.
//
// Callers MUST distinguish those two cases. "The channel closed" alone does not
// mean the command succeeded, and it does not mean the helper stopped. Closing
// on session death exists so callers can run a bounded recovery instead of
// blocking forever — never so they can assume success (issue #2610).
//
// CRITICAL: the channel is resolved ONLY by those two events. A helper that
// hangs while its session stays CONNECTED never closes it, so callers must
// bound their receive rather than assuming an outcome always arrives —
// blocking forever here is what turns a fail-closed gate into a permanent
// lockout.
func (s *Session) sendCommandWithQuiescence(id, cmdType string, payload any, timeout time.Duration) (*ipc.Envelope, <-chan *ipc.Envelope, error) {
	ch := make(chan *ipc.Envelope, 1)
	quiesced := make(chan *ipc.Envelope, 1)
	s.mu.Lock()
	if err := s.refusesWorkLocked(); err != nil {
		s.mu.Unlock()
		return nil, nil, err
	}
	if _, exists := s.pending[id]; exists {
		s.mu.Unlock()
		return nil, nil, fmt.Errorf("%w: %q (session %q)", ErrDuplicateCommand, id, s.SessionID)
	}
	s.pending[id] = pendingResponse{
		ch:           ch,
		expectedType: expectedResponseType(cmdType),
		validate:     responseValidator(cmdType, payload),
	}
	done := s.done
	s.mu.Unlock()

	var finishOnce sync.Once
	// finish always closes quiesced so no caller can block forever on a helper
	// that died mid-command. A non-nil resp is published first: that envelope is
	// the proof of completion AND the record of the outcome. A nil resp closes
	// the channel empty, which the caller must read as "unproven", not "done".
	finish := func(resp *ipc.Envelope) {
		finishOnce.Do(func() {
			s.mu.Lock()
			if current, ok := s.pending[id]; ok && current.ch == ch {
				delete(s.pending, id)
			}
			s.mu.Unlock()
			if resp != nil {
				quiesced <- resp
			}
			close(quiesced)
		})
	}
	waitForLateResponse := func() {
		go func() {
			select {
			case resp := <-ch:
				finish(resp)
			case <-done:
				// Prefer a response already delivered concurrently with teardown.
				finish(deliveredResponse(ch))
			}
		}()
	}

	if err := s.conn.SendTyped(id, cmdType, payload); err != nil {
		waitForLateResponse()
		return nil, quiesced, err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case resp, ok := <-ch:
		if !ok || resp == nil {
			finish(nil)
			return nil, quiesced, fmt.Errorf("session closed while waiting for response")
		}
		finish(resp)
		return resp, nil, nil
	case <-done:
		if resp := deliveredResponse(ch); resp != nil {
			finish(resp)
			return resp, nil, nil
		}
		finish(nil)
		return nil, quiesced, fmt.Errorf("session closed while waiting for response")
	case <-timer.C:
		waitForLateResponse()
		return nil, quiesced, ErrCommandTimeout
	}
}

// deliveredResponse returns a response RecvLoop already placed in ch, or nil.
//
// Callers use it after observing session close. RecvLoop delivers a helper's
// reply into the buffered channel before it can see the helper's EOF, so when
// the helper answers and then exits (a backup helper acking a run, sending its
// terminal result and closing), BOTH the response channel and done are ready
// by the time the waiting goroutine is scheduled. select chooses among ready
// cases at random, so without this check a command the helper actually
// answered is reported as "session closed while waiting for response" — which
// for an async backup run turns a completed job into a failure (#6918).
func deliveredResponse(ch <-chan *ipc.Envelope) *ipc.Envelope {
	select {
	case resp := <-ch:
		return resp
	default:
		return nil
	}
}

// CommandStream is an in-flight command whose helper may answer its ID more
// than once (the consent prompt's presentation acknowledgement, then its
// terminal result). Unlike SendCommand, the registration survives the first
// reply and stays until Close; replies arriving after Close are not routed.
type CommandStream struct {
	session *Session
	id      string
	ch      chan *ipc.Envelope
	done    <-chan struct{}
	once    sync.Once
}

// Envelopes delivers every reply correlated to the stream's ID, in arrival
// order. It is never closed; select on Done to observe the helper going away
// (and drain Envelopes first — a reply can land just before the close).
func (cs *CommandStream) Envelopes() <-chan *ipc.Envelope { return cs.ch }

// Done is closed when the helper session is closed.
func (cs *CommandStream) Done() <-chan struct{} { return cs.done }

// Close drops the registration. Safe to call more than once.
func (cs *CommandStream) Close() {
	cs.once.Do(func() {
		cs.session.mu.Lock()
		if current, ok := cs.session.pending[cs.id]; ok && current.ch == cs.ch {
			delete(cs.session.pending, cs.id)
		}
		cs.session.mu.Unlock()
	})
}

// commandStreamBuffer bounds the replies a stream holds before the reader
// drains them. The consent exchange needs two; extras are dropped (and
// logged) by HandleResponse rather than blocking the receive loop.
const commandStreamBuffer = 4

// OpenCommandStream sends cmdType with the given id and keeps the id
// registered for replies until the returned stream is closed. The caller owns
// all timing: nothing here times out.
func (s *Session) OpenCommandStream(id, cmdType string, payload any) (*CommandStream, error) {
	ch := make(chan *ipc.Envelope, commandStreamBuffer)
	s.mu.Lock()
	if err := s.refusesWorkLocked(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if _, exists := s.pending[id]; exists {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q (session %q)", ErrDuplicateCommand, id, s.SessionID)
	}
	s.pending[id] = pendingResponse{ch: ch}
	done := s.done
	s.mu.Unlock()

	cs := &CommandStream{session: s, id: id, ch: ch, done: done}
	if err := s.conn.SendTyped(id, cmdType, payload); err != nil {
		cs.Close()
		return nil, err
	}
	return cs, nil
}

// SendNotify sends a fire-and-forget message (no response expected). Best
// effort: unlike a command, a notification does not keep the helper from being
// replaced, and one sent just before that ends with it.
func (s *Session) SendNotify(id, msgType string, payload any) error {
	if s.BeingReplaced() {
		return ErrHelperReplacing
	}
	return s.conn.SendTyped(id, msgType, payload)
}

// HandleResponse routes a received envelope to the pending command channel.
// Returns true if the message was matched to a pending command.
func (s *Session) HandleResponse(env *ipc.Envelope) bool {
	s.mu.Lock()
	pending, ok := s.pending[env.ID]
	s.mu.Unlock()

	if ok {
		if pending.expectedType != "" && env.Type != pending.expectedType {
			log.Warn("response type mismatch, dropping",
				"id", env.ID,
				"expectedType", pending.expectedType,
				"actualType", env.Type,
				"sessionId", s.SessionID,
			)
			return true
		}
		if pending.discard {
			s.discardLateReply(env, pending.abandonedAt)
			return true
		}
		if pending.validate != nil && env.Error == "" {
			if err := pending.validate(env); err != nil {
				log.Warn("response payload validation failed, dropping",
					"id", env.ID,
					"type", env.Type,
					"sessionId", s.SessionID,
					"error", err.Error(),
				)
				return true
			}
		}
		// Deliver under s.mu, re-reading the registration: abandonPending may
		// have swapped in a tombstone since the read above, and a reply sent to
		// the abandoned channel after its last check would be lost unlogged and
		// strand the tombstone. The send never blocks, so holding s.mu is cheap.
		s.mu.Lock()
		if current, still := s.pending[env.ID]; still && current.discard {
			s.mu.Unlock()
			s.discardLateReply(env, current.abandonedAt)
			return true
		}
		dropped := false
		select {
		case pending.ch <- env:
		default:
			dropped = true
		}
		s.mu.Unlock()
		if dropped {
			log.Warn("response channel full, dropping", "id", env.ID)
		}
		return true
	}
	return false
}

// Touch updates the last-seen timestamp.
func (s *Session) Touch() {
	s.mu.Lock()
	s.LastSeen = time.Now()
	s.mu.Unlock()
}

// IdleDuration returns how long this session has been idle.
func (s *Session) IdleDuration() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return time.Since(s.LastSeen)
}

// SetCapabilities updates the session's reported capabilities.
func (s *Session) SetCapabilities(caps *ipc.Capabilities) {
	s.mu.Lock()
	s.Capabilities = caps
	s.mu.Unlock()
}

// GetCapabilities returns a copy of the session's reported capabilities, or
// nil if none have been received yet. Safe to call from any goroutine; takes
// s.mu to serialise with SetCapabilities.
//
// Snapshot-path readers (FindCapableSession, preferredDesktopSessionFromSnap,
// etc.) must use this accessor instead of reading s.Capabilities directly.
// Before the atomic-snapshot refactor, b.mu.RLock() accidentally serialised
// those reads with SetCapabilities writers; without it, direct reads race
// under -race.
func (s *Session) GetCapabilities() *ipc.Capabilities {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Capabilities == nil {
		return nil
	}
	cp := *s.Capabilities
	return &cp
}

// SetTCCStatus updates the session's macOS TCC permission status.
func (s *Session) SetTCCStatus(status *ipc.TCCStatus) {
	s.mu.Lock()
	s.TCCStatus = status
	s.mu.Unlock()
}

// GetTCCStatus returns the session's last-reported TCC permission status.
func (s *Session) GetTCCStatus() *ipc.TCCStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.TCCStatus
}

// HasScope reports whether the session was granted the given scope.
// AllowedScopes is set once in NewSession and never mutated afterward, so this
// is safe to call concurrently (e.g. from the SessionAuthenticatedHandler
// goroutine) without holding s.mu.
func (s *Session) HasScope(scope string) bool {
	for _, allowed := range s.AllowedScopes {
		if allowed == scope || allowed == "*" {
			return true
		}
	}
	return false
}

// CloseWithReason closes the session on the agent's own initiative and records
// why, so the teardown (the backup helper's death report) can say the agent
// closed it rather than that the helper exited. The reason is recorded in the
// same critical section that marks the session closed, so it is kept only when
// this call is the one that closes it: a session the helper's own hang-up (or
// anything else) closed first keeps no reason, and is reported as before.
func (s *Session) CloseWithReason(reason string) error {
	if s.broker != nil {
		return s.broker.closeSessionWithReason(s, reason)
	}
	return s.closeTransportAndPeerWithReason(reason)
}

// Close closes the underlying connection and cancels all pending commands.
func (s *Session) Close() error {
	if s.broker != nil {
		return s.broker.closeSession(s)
	}
	return s.closeTransportAndPeer()
}

func (s *Session) closeTransportAndPeer() error {
	return s.closeTransportAndPeerWithReason("")
}

// closeTransportAndPeerWithReason is closeTransportAndPeer that, when it is the
// call that closes the session, records reason (non-empty) as CloseReason.
func (s *Session) closeTransportAndPeerWithReason(reason string) error {
	transportErr := s.closeTransportWithReason(reason)
	peerErr := s.peerProcess.close()
	if transportErr != nil {
		return transportErr
	}
	return peerErr
}

func (s *Session) closeTransport() error {
	return s.closeTransportWithReason("")
}

func (s *Session) closeTransportWithReason(reason string) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	if reason != "" {
		s.closeReason.Store(&reason)
	}
	for id := range s.pending {
		delete(s.pending, id)
	}
	done := s.done
	s.mu.Unlock()

	if done != nil {
		close(done)
	}

	if s.conn == nil {
		return nil
	}
	return s.conn.Close()
}

// SessionInfo is a serializable summary of a session for status reporting.
type SessionInfo struct {
	UID            uint32            `json:"uid"`
	IdentityKey    string            `json:"identityKey"`
	Username       string            `json:"username"`
	DisplayEnv     string            `json:"displayEnv"`
	SessionID      string            `json:"sessionId"`
	Capabilities   *ipc.Capabilities `json:"capabilities,omitempty"`
	ConnectedAt    time.Time         `json:"connectedAt"`
	LastSeen       time.Time         `json:"lastSeen"`
	WinSessionID   string            `json:"winSessionId,omitempty"`
	HelperRole     ipc.HelperRole    `json:"helperRole,omitempty"`
	BinaryKind     string            `json:"binaryKind,omitempty"`
	DesktopContext string            `json:"desktopContext,omitempty"`
}

// Info returns a serializable summary of this session.
func (s *Session) Info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SessionInfo{
		UID:            s.UID,
		IdentityKey:    s.IdentityKey,
		Username:       s.Username,
		DisplayEnv:     s.DisplayEnv,
		SessionID:      s.SessionID,
		Capabilities:   s.Capabilities,
		ConnectedAt:    s.ConnectedAt,
		LastSeen:       s.LastSeen,
		WinSessionID:   s.WinSessionID,
		HelperRole:     s.HelperRole,
		BinaryKind:     s.BinaryKind,
		DesktopContext: s.DesktopContext,
	}
}

// recvEndedBy names who ended a session's receive loop, for the disconnect
// log (#12808): "agent" when the agent had already closed the session,
// "helper" when the helper hung up between frames, "helper_mid_frame" when
// it hung up inside a frame, and "error" for anything else (a framing, HMAC
// or sequence failure, a transport error). partialFrame is the Conn's own
// state (ipc.Conn.PartialFrame): a cut that lands in a resumed Recv surfaces
// as plain io.EOF, so the error alone cannot tell.
func recvEndedBy(closedByAgent, partialFrame bool, err error) string {
	switch {
	case closedByAgent:
		return "agent"
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF) && partialFrame:
		return "helper_mid_frame"
	case errors.Is(err, io.EOF):
		return "helper"
	default:
		return "error"
	}
}

// RecvLoop reads messages from the connection and dispatches them.
// It calls onMessage for each received envelope.
// Returns when the connection is closed or an error occurs.
func (s *Session) RecvLoop(onMessage func(*Session, *ipc.Envelope)) {
	for {
		env, err := s.conn.Recv()
		if err != nil {
			attrs := []any{"uid", s.UID, "sessionId", s.SessionID, "role", string(s.Info().HelperRole),
				"endedBy", recvEndedBy(s.IsClosed(), s.conn.PartialFrame(), err), "error", err.Error()}
			if reason := s.CloseReason(); reason != "" {
				attrs = append(attrs, "closeReason", reason)
			}
			log.Info("session recv loop ended", attrs...)
			return
		}
		// A Linux desktop helper is filtered before anything else sees the
		// message, including the pending-response match.
		if s.linuxInbound != nil && !s.admitLinuxDesktopInbound(env) {
			// Struck out ends the loop even if the close itself failed.
			if s.IsClosed() || s.linuxInbound.struckOut() {
				return
			}
			continue
		}
		s.Touch()

		// Restore progress travels with its command ID in the payload.
		// Keep forwarding it to the server as unsolicited progress.
		if env.Type == backupipc.TypeBackupProgress {
			if p, err := UnmarshalPayload[backupipc.BackupProgress](env); err == nil && p.CommandID != "" && p.Phase != "" {
				s.mu.Lock()
				if w := s.pending[p.CommandID].restore; w != nil {
					w.observe(p)
				}
				s.mu.Unlock()
			}
		}
		// Try to match to a pending command response first
		if s.HandleResponse(env) {
			continue
		}

		// Otherwise dispatch to the broker's message handler
		onMessage(s, env)
	}
}

// UnmarshalPayload is a helper to decode an envelope's payload into a typed struct.
func UnmarshalPayload[T any](env *ipc.Envelope) (T, error) {
	var result T
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		return result, err
	}
	return result, nil
}

func expectedResponseType(cmdType string) string {
	switch cmdType {
	case ipc.TypeCommand:
		return ipc.TypeCommandResult
	case ipc.TypeNotify:
		return ipc.TypeNotifyResult
	case ipc.TypePamRequestDialog:
		return ipc.TypePamDialogResult
	case ipc.TypePamDismissConsent:
		return ipc.TypePamDismissConsentResult
	case ipc.TypePamCloseDialog:
		return ipc.TypePamCloseDialogResult
	case ipc.TypeClipboardGet:
		return ipc.TypeClipboardData
	case ipc.TypeClipboardSet:
		return ipc.TypeClipboardSet
	case ipc.TypeDesktopStart:
		return ipc.TypeDesktopStart
	case ipc.TypeDesktopStop:
		return ipc.TypeDesktopStop
	case ipc.TypeHelperRecyclePrepare:
		return ipc.TypeHelperRecyclePrepare
	case ipc.TypeSASRequest:
		return ipc.TypeSASResponse
	case ipc.TypeLaunchProcess:
		return ipc.TypeLaunchResult
	case backupipc.TypeBackupCommand:
		return backupipc.TypeBackupResult
	case ipc.TypeCallerVerifyRequest:
		return ipc.TypeCallerVerifyResponse
	case ipc.TypeMessageShow:
		return ipc.TypeMessagePresented
	default:
		return ""
	}
}

func responseValidator(cmdType string, payload any) func(*ipc.Envelope) error {
	switch cmdType {
	case ipc.TypeCallerVerifyRequest:
		// Only an offered number, not_me or timeout is a legal answer. A
		// malformed answer is dropped here, so the caller times out (never
		// approves) instead of acting on it.
		req, ok := payload.(ipc.CallerVerifyRequest)
		if !ok {
			return func(*ipc.Envelope) error { return fmt.Errorf("caller_verify request payload has unexpected type") }
		}
		return func(env *ipc.Envelope) error {
			var answer ipc.CallerVerifyResponse
			if err := json.Unmarshal(env.Payload, &answer); err != nil {
				return fmt.Errorf("unmarshal caller_verify response: %w", err)
			}
			if !req.AnswerAllowed(answer.Choice) {
				return fmt.Errorf("caller_verify response carries an unoffered choice")
			}
			return nil
		}
	case ipc.TypeCommand:
		req, ok := payload.(ipc.IPCCommand)
		if !ok || req.CommandID == "" {
			return nil
		}
		return func(env *ipc.Envelope) error {
			var result ipc.IPCCommandResult
			if err := json.Unmarshal(env.Payload, &result); err != nil {
				return fmt.Errorf("unmarshal command result: %w", err)
			}
			if result.CommandID != req.CommandID {
				return fmt.Errorf("commandId mismatch: expected %q got %q", req.CommandID, result.CommandID)
			}
			return nil
		}
	case ipc.TypeDesktopStart:
		req, ok := payload.(ipc.DesktopStartRequest)
		if !ok || req.SessionID == "" {
			return nil
		}
		return func(env *ipc.Envelope) error {
			var result ipc.DesktopStartResponse
			if err := json.Unmarshal(env.Payload, &result); err != nil {
				return fmt.Errorf("unmarshal desktop start response: %w", err)
			}
			if result.SessionID != req.SessionID {
				return fmt.Errorf("sessionId mismatch: expected %q got %q", req.SessionID, result.SessionID)
			}
			return nil
		}
	case backupipc.TypeBackupCommand:
		req, ok := payload.(backupipc.BackupCommandRequest)
		if !ok || req.CommandID == "" {
			return nil
		}
		return func(env *ipc.Envelope) error {
			var result backupipc.BackupCommandResult
			if err := json.Unmarshal(env.Payload, &result); err != nil {
				return fmt.Errorf("unmarshal backup command result: %w", err)
			}
			if result.CommandID != req.CommandID {
				return fmt.Errorf("backup commandId mismatch: expected %q got %q", req.CommandID, result.CommandID)
			}
			return nil
		}
	default:
		return nil
	}
}
