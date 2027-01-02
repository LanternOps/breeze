package userhelper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"net"
	"os"
	osexec "os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/executor"
	"github.com/breeze-rmm/agent/internal/helper"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/pamactuator"
	"github.com/breeze-rmm/agent/internal/procoutput"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/remote/clipboard"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

var log = logging.L("userhelper")

var newPamActuator = pamactuator.New

// runTCCCheckLoop is a seam over RunTCCCheckLoop so the per-Run goroutine
// teardown contract can be asserted on any platform.
var runTCCCheckLoop = RunTCCCheckLoop

const (
	maxLaunchBinaryPathBytes = 4096
	maxLaunchArgs            = 32
	maxLaunchArgBytes        = 4096
)

// Client is the user-helper side of the IPC connection to the root daemon.
type Client struct {
	socketPath string
	// serverVerifier decides, before any byte of the auth handshake is sent,
	// whether the process that accepted the connection is the broker. Set to
	// the platform verifier by NewWithOptions (Unix only; Windows verifies
	// inside its own dialIPC). Tests substitute it to talk to a non-root
	// listener.
	serverVerifier func(conn net.Conn, socketPath string) error
	role           ipc.HelperRole // "system" or "user"
	binaryKind     string
	context        string
	// logindSessionID and spawnTicket are set only on the Linux desktop
	// helper (NewLinuxDesktopClient). The ticket is single-use: authenticate
	// clears it after its one attempt, and it is never logged.
	logindSessionID string
	spawnTicket     string
	// connMu guards conn against the Stop-from-another-goroutine race the
	// reconnect supervisor creates; see connect and currentConn.
	connMu     sync.Mutex
	conn       *ipc.Conn
	sessionKey []byte
	// consentPromptActive is set while a v2 consent dialog is on screen, so
	// a second prompt is refused instead of stacked (handleConsentRequest).
	consentPromptActive atomic.Bool
	consentMu           sync.Mutex
	consentNonce        string             // v2 prompt on screen, "" when none
	consentCancel       context.CancelFunc // closes that prompt's dialog
	agentID             string
	scopes              []string
	stopChan            chan struct{}
	desktopMgr          *helperDesktopManager
	prompts             *nativePromptRenderer // prompt host renderer (#10190)

	// pamDialogs holds the open PAM elevation dialogs, for pam_close_dialog
	// (#10370).
	pamDialogs pamDialogRegistry

	// inFlight counts the dialog and command handlers running now (see
	// goTracked), so the helper never restarts itself under one (#11292).
	inFlight atomic.Int32

	// intakeMu is held by the command loop while it dispatches one message,
	// and by holdForSelfRestart to set intakeHold; intakeHold, non-nil while
	// a self-restart is about to exit, makes the loop wait before the next
	// message (#11292). Closed when the hold lifts.
	intakeMu   sync.Mutex
	intakeHold chan struct{}

	// agentHandlesTCCNotice is this connection's
	// AuthResponse.AgentHandlesTCCNotice (#10190 W04), set at authentication.
	agentHandlesTCCNotice bool

	// desktopFence is the helper half of the start fence: seeded from
	// the service on connect, maintained from the starts and stops this helper
	// sees. Zero value ready to use.
	desktopFence helperDesktopFence
	executor     *executor.Executor
	pendingMu    sync.Mutex
	pending      map[string]chan *ipc.Envelope
	sasReqSeq    atomic.Uint64
	clipReadSeq  atomic.Uint64

	// authenticatedAt is set when the broker accepts the helper. Zero when
	// the client has never completed auth on this Run(). Reset on each Run().
	authMu          sync.RWMutex
	authenticatedAt time.Time
}

// AuthenticatedAt returns the time at which the helper completed auth with
// the broker on the most recent Run(). Returns the zero time if the client
// never successfully authenticated.
func (c *Client) AuthenticatedAt() time.Time {
	c.authMu.RLock()
	defer c.authMu.RUnlock()
	return c.authenticatedAt
}

// setAuthenticatedAt records the moment auth completed.
func (c *Client) setAuthenticatedAt(t time.Time) {
	c.authMu.Lock()
	c.authenticatedAt = t
	c.authMu.Unlock()
}

// New creates a new user helper client with the given role.
// Role should be ipc.HelperRoleSystem or ipc.HelperRoleUser.
func New(socketPath string, role ipc.HelperRole) *Client {
	return NewWithOptions(socketPath, role, "", "")
}

func NewWithOptions(socketPath string, role ipc.HelperRole, binaryKind, context string) *Client {
	if role == "" {
		role = ipc.HelperRoleSystem
	}
	if binaryKind == "" {
		binaryKind = ipc.HelperBinaryUserHelper
	}
	c := &Client{
		socketPath:     socketPath,
		serverVerifier: platformServerVerifier,
		role:           role,
		binaryKind:     binaryKind,
		context:        context,
		stopChan:       make(chan struct{}),
		desktopMgr:     newHelperDesktopManager(role, context),
		executor:       executor.NewForUserHelper(),
		pending:        make(map[string]chan *ipc.Envelope),
	}
	show := showNativePromptOS
	if role == ipc.HelperRoleSystem {
		show = showSystemPromptOS // W07: the elevation first question (P14)
	}
	c.prompts = newNativePromptRenderer(advertisedNativePromptKinds(role), show, c.sendPromptMessage, time.Now)
	return c
}

// closePrompts takes every native prompt dialog down when the connection
// ends; a new client re-receives what is still open after reconnect.
func (c *Client) closePrompts() {
	if c.prompts != nil {
		c.prompts.closeAll()
	}
}

// sendPromptMessage sends a renderer -> agent prompt message (#10190).
func (c *Client) sendPromptMessage(msgType string, payload any) error {
	conn := c.currentConn()
	if conn == nil {
		return errors.New("prompt: not connected")
	}
	return conn.SendTyped(fmt.Sprintf("%s-%d", msgType, promptMessageSeq.Add(1)), msgType, payload)
}

// Run connects to the root daemon, authenticates, and enters the command loop.
// Blocks until stopChan is closed or the connection drops.
func (c *Client) Run() error {
	// Exempt the helper from macOS App Nap before doing anything else, so the
	// OS can't suspend/throttle the IPC read loop and starve the keepalive
	// TypePong reply (issue #2273). No-op on non-macOS / nocgo builds.
	guardAgainstAppNap()

	// runDone closes when this Run returns for ANY reason — a dropped
	// connection as well as an explicit Stop. Per-Run goroutines must key off
	// this, not c.stopChan: the reconnect supervisor discards a client after
	// Run returns and never calls Stop, so a goroutine watching stopChan
	// alone is stranded holding a dead *ipc.Conn until its own timeout. For
	// the TCC check loop that is up to three 60-minute intervals, and the
	// orphans accumulate one per reconnect (#4194).
	runDone := make(chan struct{})
	defer close(runDone)

	if err := c.connect(); err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	defer c.conn.Close()
	defer c.desktopMgr.stopAll() // Release DXGI/COM handles on any exit path
	defer c.closePrompts()       // No native prompt dialog outlives its connection (#10190)

	if err := c.authenticate(); err != nil {
		return fmt.Errorf("authenticate: %w", err)
	}

	caps := c.currentCapabilities()
	if err := c.sendCapabilitiesMessage(caps); err != nil {
		log.Warn("failed to send capabilities", "error", err)
	}
	// A failed macOS capture probe must not latch CanCapture=false for the
	// whole connection (#6105): keep re-probing and re-send when it recovers.
	if needsCaptureReprobe(captureReprobeGOOS, c.binaryKind, caps) {
		log.Warn("desktop capture probe failed at connect; re-probing in the background",
			"context", c.context)
		safeGo("capture_reprobe", func() {
			runCaptureReprobe(runDone, captureReprobeConfig{
				initialDelay: captureReprobeInitialDelay,
				maxDelay:     captureReprobeMaxDelay,
				canProbe:     func() bool { return !c.desktopMgr.hasActiveSessions() },
				detect:       c.currentCapabilities,
				send:         c.sendCapabilitiesMessage,
			})
		})
	}

	// Set SAS callback: route through IPC to the SCM service which can call SendSAS
	c.desktopMgr.mgr.OnSASRequest = func() error {
		return c.requestSASViaIPC()
	}

	// Wire the revocation-lease bridge: this process hosts the capture session
	// but has no command WebSocket, so its lease watchdog renews over IPC and
	// the service turns that into a renew on the socket. Without this the
	// watchdog asks nobody, no answer ever arrives, and the session is killed
	// at expiresAt+grace — 150s after start on every service/daemon install.
	c.desktopMgr.mgr.WireHelperRevocationLease(func(msgType string, payload any) error {
		return c.conn.SendTyped("desk-lease-renew", msgType, payload)
	})

	// Notify the service when a WebRTC peer connection drops so it can relay
	// the disconnect to the API and allow the viewer to reconnect. reason
	// (#5300) carries the no-video watchdog's swallowed capture error, when
	// one was recorded, across the helper->service IPC boundary.
	c.desktopMgr.mgr.OnSessionStopped = func(sessionID, reason string) {
		notice := ipc.DesktopPeerDisconnectedNotice{SessionID: sessionID, Reason: reason}
		if err := c.conn.SendTyped("desk-disc-"+sessionID, ipc.TypeDesktopPeerDisconnected, notice); err != nil {
			log.Warn("failed to send desktop peer disconnect via IPC", "session", sessionID, "error", err)
		}
	}

	c.wireDesktopICETrickle()

	// Hand each session's clipboard counters to the service for the central
	// audit log (#1012). Sent once, from session teardown.
	c.desktopMgr.mgr.OnClipboardSummary = func(sessionID string, summary ipc.ClipboardSummary) {
		notice := ipc.DesktopClipboardSummaryNotice{SessionID: sessionID, Clipboard: summary}
		if err := c.conn.SendTyped("desk-clip-"+sessionID, ipc.TypeDesktopClipboardSummary, notice); err != nil {
			log.Warn("failed to send desktop clipboard summary via IPC", "session", sessionID, "error", err)
		}
	}

	c.wireDesktopClipboard(runtime.GOOS)

	// Start TCC permission check loop (macOS only; no-op on other platforms).
	// It never captures the screen (#8390), so it needs no coordination with
	// a live session's capturer.
	agentHandlesTCC := c.agentHandlesTCCNotice
	safeGo("tcc_check", func() {
		runTCCCheckLoop(c.conn, runDone, c.context, c.binaryKind, agentHandlesTCC, c)
	})

	log.Info("user helper connected and authenticated", "agentId", c.agentID)

	// Relay queued and future warn+ log records to the agent for the life of
	// this connection, when the process has no shipper of its own (#9266).
	if fwd := activeLogForwarder.Load(); fwd != nil {
		conn := c.conn
		safeGo("log_forward", func() { fwd.Pump(conn, runDone) })
	}

	// Enter command loop
	return c.commandLoop()
}

// Stop signals the client to shut down gracefully.
func (c *Client) Stop() {
	select {
	case <-c.stopChan:
	default:
		close(c.stopChan)
	}
	if c.desktopMgr != nil {
		c.desktopMgr.stopAll()
	}
	if conn := c.currentConn(); conn != nil {
		// Best-effort courtesy notice on the way out; the broker also notices
		// the socket closing, so a failure here changes nothing.
		_ = conn.SendTyped("disconnect", ipc.TypeDisconnect, nil)
		_ = conn.Close()
	}
}

func (c *Client) connect() error {
	conn, err := c.dialIPC()
	if err != nil {
		return err
	}
	// Guard the write: Stop() reads c.conn from the supervisor's shutdown
	// goroutine, which can run concurrently with Run() dialling. Every other
	// read happens on the Run goroutine (or on handler goroutines it starts
	// after connect returns), so it is ordered behind this write already.
	c.connMu.Lock()
	c.conn = ipc.NewConn(conn)
	c.connMu.Unlock()
	return nil
}

// currentConn returns the live connection, or nil if Run has not dialled yet.
func (c *Client) currentConn() *ipc.Conn {
	c.connMu.Lock()
	defer c.connMu.Unlock()
	return c.conn
}

// dialIPC is implemented in client_windows.go and client_unix.go.

func (c *Client) authenticate() error {
	// The spawn ticket is good for one attempt whatever its outcome.
	defer func() { c.spawnTicket = "" }()

	var (
		uid      uint64
		sid      string
		username string
	)

	if runtime.GOOS == "windows" {
		// Bypass os/user on Windows entirely: user.Current() caches its
		// result via sync.Once, so a CreateProcessAsUser race that fails
		// the first lookup poisons every subsequent call. Query the kernel
		// token directly instead (see sid_windows.go).
		retrySID, retryErr := lookupSIDWithRetry()
		if retryErr != nil {
			return retryErr
		}
		sid = retrySID

		uname, unameErr := lookupUsernameDirect()
		if unameErr != nil {
			return fmt.Errorf("get current username: %w", unameErr)
		}
		username = uname
	} else {
		resolvedUID, resolvedUser, err := resolveUnixIdentity()
		if err != nil {
			return fmt.Errorf("get current user: %w", err)
		}
		uid = resolvedUID
		username = resolvedUser
	}

	if username == "" {
		return fmt.Errorf("authenticate: empty username after platform lookup")
	}
	if runtime.GOOS == "windows" && !looksLikeSID(sid) {
		return fmt.Errorf("authenticate: invalid SID %q after platform lookup", sid)
	}

	binaryHash, _ := computeSelfHash()
	displayEnv := detectDisplayEnv()
	// Opaque, host-identity-free session id (#3109) — see newSessionID.
	sessionID := newSessionID()
	promptProtocol, promptKinds := NativePromptAdvertisement(c.role)

	supportsConsent := consentUISupported()
	authReq := ipc.AuthRequest{
		ProtocolVersion:   ipc.ProtocolVersion,
		UID:               uint32(uid),
		SID:               sid,
		Username:          username,
		SessionID:         sessionID,
		DisplayEnv:        displayEnv,
		PID:               os.Getpid(),
		BinaryHash:        binaryHash,
		WinSessionID:      currentWinSessionID(),
		HelperRole:        c.role,
		BinaryKind:        c.binaryKind,
		DesktopContext:    c.context,
		SupportsConsentUI: supportsConsent,
		// Advertised only alongside SupportsConsentUI: the agent hands v2
		// prompts only to helpers that render them (sessionbroker's
		// consentProtocolFromAuth applies the same condition).
		ConsentProtocolVersion:     consentProtocolForAuth(supportsConsent),
		SupportsTargetedPamDismiss: supportsTargetedPamDismissForAuth(c.role),
		SupportsPamDialogClose:     supportsPamDialogCloseForAuth(c.role),
		// Prompt host (#10190): protocol 1 with zero kinds in W02, so the
		// broker grants no prompt scope and every prompt stays legacy.
		PromptProtocolVersion: promptProtocol,
		PromptKinds:           promptKinds,
		RendererVersion:       helperRendererVersion(),
		// The session's UI language (#10190 W03); the agent negotiates it.
		UILocale: helperUILocale(),
	}
	// Only the Linux desktop helper carries these; the broker refuses them
	// on any other role or binary kind.
	if c.spawnTicket != "" {
		authReq.SpawnTicket = c.spawnTicket
		authReq.LogindSessionID = c.logindSessionID
	}

	if err := c.conn.SendTyped("auth", ipc.TypeAuthRequest, authReq); err != nil {
		return fmt.Errorf("send auth request: %w", err)
	}

	// Read auth response (or pre-auth reject, if the broker bounced us
	// before reading our auth request).
	env, err := c.conn.Recv()
	if err != nil {
		return fmt.Errorf("recv auth response: %w", err)
	}

	if env.Type == ipc.TypePreAuthReject {
		var rej ipc.PreAuthReject
		if err := json.Unmarshal(env.Payload, &rej); err != nil {
			return fmt.Errorf("unmarshal pre_auth_reject: %w", err)
		}
		if rej.Permanent {
			return &PermanentRejectError{Code: rej.Code, Reason: rej.Reason}
		}
		return fmt.Errorf("broker pre-auth reject: %s (%s)", rej.Reason, rej.Code)
	}

	if env.Type != ipc.TypeAuthResponse {
		return fmt.Errorf("expected auth_response, got %s", env.Type)
	}

	var authResp ipc.AuthResponse
	if err := json.Unmarshal(env.Payload, &authResp); err != nil {
		return fmt.Errorf("unmarshal auth response: %w", err)
	}

	if !authResp.Accepted {
		if authResp.Permanent {
			code := authResp.Code
			if code == "" {
				code = "auth_rejected"
			}
			return &PermanentRejectError{Code: code, Reason: authResp.Reason}
		}
		return fmt.Errorf("auth rejected: %s", authResp.Reason)
	}

	// Set session key
	key, err := hex.DecodeString(authResp.SessionKey)
	if err != nil {
		return fmt.Errorf("decode session key: %w", err)
	}
	c.conn.SetSessionKey(key)
	c.sessionKey = key
	c.agentID = authResp.AgentID
	c.scopes = authResp.AllowedScopes
	c.agentHandlesTCCNotice = !ShowsOwnTCCReminder(authResp)
	c.setAuthenticatedAt(time.Now())

	return nil
}

// currentCapabilities computes the capabilities this helper would report now.
// On macOS desktop helpers this runs the non-capturing access check.
func (c *Client) currentCapabilities() ipc.Capabilities {
	caps := detectCapabilitiesFn(c.binaryKind, c.context)
	// On Windows, user-role helpers cannot capture desktop (no SYSTEM token
	// for UAC/lock screen). On macOS, the user-role helper is the only process
	// that CAN capture — the root daemon lacks GUI session access.
	if c.role == ipc.HelperRoleUser && runtime.GOOS == "windows" {
		caps.CanCapture = false
	}
	return caps
}

func (c *Client) sendCapabilitiesMessage(caps ipc.Capabilities) error {
	return c.conn.SendTyped("caps", ipc.TypeCapabilities, caps)
}

func (c *Client) hasScope(scope string) bool {
	for _, allowed := range c.scopes {
		if allowed == scope || allowed == "*" {
			return true
		}
	}
	return false
}

func (c *Client) authorizeCommand(cmdType string) error {
	switch cmdType {
	case tools.CmdScript, tools.CmdRunScript, tools.CmdScriptCancel, tools.CmdScriptListRunning, "exec":
		if !c.hasScope("run_as_user") {
			return fmt.Errorf("command %s requires run_as_user scope", cmdType)
		}
	case tools.CmdTakeScreenshot, tools.CmdComputerAction:
		if c.hasScope("desktop") {
			return nil
		}
		if runtime.GOOS == "darwin" && c.hasScope("run_as_user") {
			return nil
		}
		return fmt.Errorf("command %s requires desktop scope", cmdType)
	default:
		return fmt.Errorf("unsupported command type: %s", cmdType)
	}
	return nil
}

func (c *Client) commandLoop() error {
	defer c.closePendingResponses()

	for {
		select {
		case <-c.stopChan:
			return nil
		default:
		}

		// Set a read deadline so we can check stopChan periodically
		c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))

		env, err := c.conn.Recv()
		if err != nil {
			if isTimeout(err) {
				// Send ping to keep alive
				if pingErr := c.conn.SendTyped("ping", ipc.TypePing, nil); pingErr != nil {
					return fmt.Errorf("keepalive ping failed: %w", pingErr)
				}
				continue
			}
			return fmt.Errorf("recv: %w", err)
		}

		// A self-restart about to exit holds intake (#11292): wait for it to
		// lift, or stop.
		if !c.admitIntake() {
			return nil
		}
		done, err := func() (bool, error) {
			defer c.intakeMu.Unlock()
			return c.dispatch(env)
		}()
		if done {
			return err
		}
	}
}

// dispatch handles one message from the daemon. done reports that the
// command loop should return err.
func (c *Client) dispatch(env *ipc.Envelope) (done bool, err error) {
	switch env.Type {
	case ipc.TypePing:
		if err := c.conn.SendTyped(env.ID, ipc.TypePong, nil); err != nil {
			return true, fmt.Errorf("pong send failed: %w", err)
		}

	case ipc.TypePong:
		// Response to our keepalive ping — no action needed

	case ipc.TypeCommand:
		c.goTracked("command", func() { c.handleCommand(env) })

	case ipc.TypeNotify:
		c.goTracked("notify", func() { c.handleNotify(env) })

	case ipc.TypePamRequestDialog:
		c.goTracked("pam_dialog", func() { c.handlePamDialog(env) })

	case ipc.TypePamDismissConsent:
		safeGo("pam_dismiss_consent", func() { c.handlePamDismissConsent(env) })

	case ipc.TypePamCloseDialog:
		safeGo("pam_close_dialog", func() { c.handlePamCloseDialog(env) })

	case ipc.TypeConsentRequest:
		c.goTracked("consent_request", func() { c.handleConsentRequest(env) })

	case ipc.TypeConsentCancel:
		c.handleConsentCancel(env)

	case ipc.TypeBannerShow:
		safeGo("banner_show", func() { c.handleBannerShowEnvelope(env) })

	case ipc.TypeBannerHide:
		safeGo("banner_hide", func() { c.handleBannerHideEnvelope(env) })

	case ipc.TypeTrayUpdate:
		safeGo("tray_update", func() { c.handleTrayUpdate(env) })

	case ipc.TypeDesktopFenceSync:
		// Applied INLINE, not on a goroutine: the service waits for this
		// reply before it sends any generation-bearing start, so the reply
		// is the readiness barrier. Dispatching it concurrently with the
		// start that follows would defeat that.
		c.handleDesktopFenceSync(env)

	case ipc.TypeDesktopStart:
		c.goTracked("desktop_start", func() { c.handleDesktopStart(env) })

	case ipc.TypeDesktopStop:
		safeGo("desktop_stop", func() { c.handleDesktopStop(env) })

	case ipc.TypeDesktopLeaseUpdate:
		safeGo("desktop_lease_update", func() { c.handleDesktopLeaseUpdate(env) })

	case ipc.TypeDesktopICETrickleBegin:
		safeGo("desktop_ice_trickle_begin", func() { c.handleDesktopICETrickleBegin(env) })

	case ipc.TypeDesktopRemoteICECandidate:
		safeGo("desktop_remote_ice_candidate", func() { c.handleDesktopRemoteICECandidate(env) })

	case ipc.TypeDesktopInput:
		safeGo("desktop_input", func() { c.handleDesktopInput(env) })

	case ipc.TypeConsoleUserChanged:
		// Applied INLINE, not on a goroutine: the viewers must see a logout
		// and the login after it in that order.
		c.handleConsoleUserChanged(env)

	case ipc.TypeClipboardGet:
		safeGo("clipboard_get", func() { c.handleClipboardGet(env) })

	case ipc.TypeClipboardSet:
		safeGo("clipboard_set", func() { c.handleClipboardSet(env) })

	case ipc.TypeLaunchProcess:
		c.goTracked("launch_process", func() { c.handleLaunchProcess(env) })

	case ipc.TypeSASResponse:
		if !c.resolvePendingResponse(env) {
			log.Warn("unsolicited sas_response from daemon", "id", env.ID)
		}

	case ipc.TypeDesktopClipboardReadResult:
		c.handleDesktopClipboardReadResult(env)

	case ipc.TypePromptShow, ipc.TypePromptUpdate, ipc.TypePromptClose, ipc.TypePromptActionResult, ipc.TypePromptBrandingSync:
		if c.prompts != nil {
			c.prompts.handle(env)
		}

	case ipc.TypeDisconnect:
		log.Info("disconnect received from daemon")
		return true, nil

	default:
		log.Warn("unknown message type", "type", env.Type)
	}
	return false, nil
}

func (c *Client) registerPendingResponse(id string) chan *ipc.Envelope {
	ch := make(chan *ipc.Envelope, 1)
	c.pendingMu.Lock()
	c.pending[id] = ch
	c.pendingMu.Unlock()
	return ch
}

func (c *Client) unregisterPendingResponse(id string) {
	var ch chan *ipc.Envelope
	c.pendingMu.Lock()
	ch = c.pending[id]
	delete(c.pending, id)
	c.pendingMu.Unlock()
	if ch != nil {
		close(ch)
	}
}

func (c *Client) resolvePendingResponse(env *ipc.Envelope) bool {
	var ch chan *ipc.Envelope
	c.pendingMu.Lock()
	ch = c.pending[env.ID]
	if ch != nil {
		delete(c.pending, env.ID)
	}
	c.pendingMu.Unlock()
	if ch == nil {
		return false
	}
	select {
	case ch <- env:
	default:
		log.Warn("pending response channel full, dropping", "id", env.ID)
	}
	close(ch)
	return true
}

func (c *Client) closePendingResponses() {
	c.pendingMu.Lock()
	chans := make([]chan *ipc.Envelope, 0, len(c.pending))
	for id, ch := range c.pending {
		delete(c.pending, id)
		chans = append(chans, ch)
	}
	c.pendingMu.Unlock()
	for _, ch := range chans {
		close(ch)
	}
}

// goTracked is safeGo for a handler the helper must not restart itself under
// (#11292): a consent, PAM or notification dialog, a command or process
// launch, or a desktop session still starting. The count drops when fn
// returns or panics.
func (c *Client) goTracked(name string, fn func()) {
	c.inFlight.Add(1)
	safeGo(name, func() {
		defer c.inFlight.Add(-1)
		fn()
	})
}

// selfRestartIntakeHoldLimit bounds how long a self-restart holds intake:
// the exit takes milliseconds, so a hold still in place after this means the
// exit did not happen, and the helper takes work again.
var selfRestartIntakeHoldLimit = 30 * time.Second

// admitIntake returns with intakeMu held once no self-restart hold is in
// place, or false (without the lock) when the client stopped while held.
func (c *Client) admitIntake() bool {
	for {
		c.intakeMu.Lock()
		hold := c.intakeHold
		if hold == nil {
			return true
		}
		c.intakeMu.Unlock()
		select {
		case <-hold:
		case <-c.stopChan:
			return false
		}
	}
}

// holdForSelfRestart stops the command loop taking new messages, then
// reports what is still in progress (selfRestartGuard). Taking intakeMu
// waits out the message being dispatched now, so anything it started is
// counted. When something is busy the hold lifts at once; otherwise it stays
// until the process exits, or selfRestartIntakeHoldLimit passes.
func (c *Client) holdForSelfRestart() string {
	hold := make(chan struct{})
	c.intakeMu.Lock()
	c.intakeHold = hold
	c.intakeMu.Unlock()
	if busy := c.selfRestartBusy(); busy != "" {
		c.liftIntakeHold(hold)
		return busy
	}
	limit := selfRestartIntakeHoldLimit
	time.AfterFunc(limit, func() {
		if c.liftIntakeHold(hold) {
			log.Warn("helper did not exit after asking for a self-restart; taking work again",
				"heldFor", limit.String())
		}
	})
	return ""
}

// liftIntakeHold lifts hold if it is still the one in place and reports
// whether it did.
func (c *Client) liftIntakeHold(hold chan struct{}) bool {
	c.intakeMu.Lock()
	defer c.intakeMu.Unlock()
	if c.intakeHold != hold {
		return false
	}
	c.intakeHold = nil
	close(hold)
	return true
}

// selfRestartBusy names what the helper is in the middle of, or "" when a
// self-restart would interrupt nothing: no remote desktop session, no native
// prompt on screen, no tracked handler running.
func (c *Client) selfRestartBusy() string {
	if c.desktopMgr != nil && c.desktopMgr.hasActiveSessions() {
		return "remote desktop session active"
	}
	if c.prompts != nil && c.prompts.activeCount() > 0 {
		return "prompt window open"
	}
	if c.inFlight.Load() > 0 {
		return "dialog or command in progress"
	}
	return ""
}

// safeGo runs fn in a goroutine with panic recovery. If fn panics, the panic
// is logged with a stack trace instead of crashing the entire helper process.
// This prevents Windows API / COM / DXGI panics from killing the IPC pipe and
// leaving GPU resources locked.
func safeGo(name string, fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				buf := make([]byte, 4096)
				n := runtime.Stack(buf, false)
				log.Error("recovered panic in handler",
					"handler", name,
					"panic", fmt.Sprintf("%v", r),
					"stack", string(buf[:n]),
				)
			}
		}()
		fn()
	}()
}

// runCommandRecovered runs a command handler and converts a panic into a
// failed result. safeGo already keeps a panic from killing the helper, but it
// cannot reply: without this the agent waits out its whole IPC budget (65 s for
// take_screenshot) and reports a timeout instead of the real failure (#10304).
func runCommandRecovered(cmd ipc.IPCCommand, fn func() ipc.IPCCommandResult) (result ipc.IPCCommandResult) {
	defer func() {
		if r := recover(); r != nil {
			buf := make([]byte, 4096)
			n := runtime.Stack(buf, false)
			log.Error("recovered panic in command handler",
				"command", cmd.Type,
				"commandId", cmd.CommandID,
				"panic", fmt.Sprintf("%v", r),
				"stack", string(buf[:n]),
			)
			result = ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     fmt.Sprintf("%s failed: internal panic in user helper: %v", cmd.Type, r),
			}
		}
	}()
	return fn()
}

func (c *Client) handleCommand(env *ipc.Envelope) {
	var cmd ipc.IPCCommand
	if err := json.Unmarshal(env.Payload, &cmd); err != nil {
		if sendErr := c.conn.SendTyped(env.ID, ipc.TypeCommandResult, ipc.IPCCommandResult{
			CommandID: env.ID,
			Status:    "failed",
			Error:     fmt.Sprintf("invalid command payload: %v", err),
		}); sendErr != nil {
			log.Warn("failed to send command error response", "id", env.ID, "error", sendErr)
		}
		return
	}

	if err := c.authorizeCommand(cmd.Type); err != nil {
		if sendErr := c.conn.SendTyped(env.ID, ipc.TypeCommandResult, ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     err.Error(),
		}); sendErr != nil {
			log.Warn("failed to send unauthorized command response", "id", env.ID, "error", sendErr)
		}
		return
	}

	// Dispatch based on command type. Screenshot/computer_action need to run
	// in the user session (this process) since the service runs in Session 0
	// and has no display for DXGI/GDI/SendInput.
	result := runCommandRecovered(cmd, func() ipc.IPCCommandResult {
		switch cmd.Type {
		case tools.CmdTakeScreenshot, tools.CmdComputerAction:
			return c.executeToolCommand(cmd)
		case "exec":
			return c.executeProcess(cmd)
		case tools.CmdScript, tools.CmdRunScript, tools.CmdScriptCancel, tools.CmdScriptListRunning:
			return c.executeScript(cmd)
		default:
			return ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     fmt.Sprintf("unsupported command type: %s", cmd.Type),
			}
		}
	})
	if err := c.conn.SendTyped(env.ID, ipc.TypeCommandResult, result); err != nil {
		log.Warn("failed to send command result", "id", env.ID, "error", err)
	}
}

func (c *Client) handleLaunchProcess(env *ipc.Envelope) {
	var req ipc.LaunchProcessRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
			Error: fmt.Sprintf("invalid payload: %v", err),
		})
		return
	}

	if err := validateLaunchProcessRequest(&req); err != nil {
		c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
			Error: err.Error(),
		})
		return
	}
	if !c.hasScope("run_as_user") {
		c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
			Error: "launch_process requires run_as_user scope",
		})
		return
	}

	// Security: only allow launching the agent's own binary (e.g., Breeze Helper).
	// Prevents arbitrary code execution if the IPC channel is compromised.
	selfPath, err := os.Executable()
	if err == nil {
		if !isAllowedLaunchBinary(selfPath, req.BinaryPath) {
			log.Warn("launch_process rejected: binary not in agent directory",
				"requested", req.BinaryPath, "agentDir", filepath.Dir(filepath.Clean(selfPath)))
			c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
				Error: "binary path not in allowed launch directory",
			})
			return
		}
	}

	cmd := procspawn.Command(req.BinaryPath, req.Args...)
	cmd.Dir = filepath.Dir(req.BinaryPath)
	hideWindow(cmd)
	if err := cmd.Start(); err != nil {
		log.Warn("failed to launch process", "binary", req.BinaryPath, "args", req.Args, "error", err.Error())
		c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
			Error: err.Error(),
		})
		return
	}

	log.Info("launched process as user", "binary", req.BinaryPath, "args", req.Args, "pid", cmd.Process.Pid)
	c.conn.SendTyped(env.ID, ipc.TypeLaunchResult, ipc.LaunchProcessResult{
		OK:  true,
		PID: cmd.Process.Pid,
	})

	// Don't wait for the process — release it so it runs independently.
	cmd.Process.Release()
}

func validateLaunchProcessRequest(req *ipc.LaunchProcessRequest) error {
	req.BinaryPath = strings.TrimSpace(req.BinaryPath)
	if req.BinaryPath == "" {
		return fmt.Errorf("binaryPath is required")
	}
	if len(req.BinaryPath) > maxLaunchBinaryPathBytes {
		return fmt.Errorf("binaryPath too large")
	}
	if containsControlChar(req.BinaryPath) {
		return fmt.Errorf("binaryPath contains invalid control characters")
	}
	if len(req.Args) > maxLaunchArgs {
		return fmt.Errorf("too many launch arguments")
	}
	for i := range req.Args {
		req.Args[i] = strings.TrimSpace(req.Args[i])
		if len(req.Args[i]) > maxLaunchArgBytes {
			return fmt.Errorf("launch argument too large")
		}
		if containsControlChar(req.Args[i]) {
			return fmt.Errorf("launch argument contains invalid control characters")
		}
	}
	return nil
}

func containsControlChar(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isAllowedLaunchBinary(selfPath, requestedPath string) bool {
	candidateDir := filepath.Dir(resolveLaunchPath(requestedPath))
	allowedDirs := []string{
		filepath.Dir(resolveLaunchPath(selfPath)),
		filepath.Dir(resolveLaunchPath(helper.DefaultBinaryPath())),
	}
	for _, dir := range allowedDirs {
		if candidateDir == dir {
			return true
		}
	}
	return false
}

func resolveLaunchPath(path string) string {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(path)
}

func (c *Client) executeScript(cmd ipc.IPCCommand) ipc.IPCCommandResult {
	var payload map[string]any
	if err := json.Unmarshal(cmd.Payload, &payload); err != nil {
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     "invalid payload",
		}
	}

	switch cmd.Type {
	case tools.CmdScriptCancel:
		executionID := getStringOrDefault(payload, "executionId", "")
		if executionID == "" {
			return ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     "executionId is required",
			}
		}

		// #3525: mirror the agent-side structured outcome. "no such execution"
		// used to come back as a failed IPC result, indistinguishable from a
		// failed kill — and the agent needs the difference to decide whether
		// not_found is the whole fleet's answer.
		outcome, err := c.executor.Cancel(executionID, cmd.CommandID,
			getIntOrDefault(payload, "graceSeconds", defaultCancelGraceSeconds))
		if err != nil {
			return ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     err.Error(),
			}
		}

		resultJSON, err := json.Marshal(map[string]any{
			"executionId": executionID,
			"outcome":     string(outcome),
			"cancelled":   outcome == executor.CancelTerminated,
		})
		if err != nil {
			return ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     fmt.Sprintf("marshal result: %v", err),
			}
		}

		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "completed",
			Result:    resultJSON,
		}

	case tools.CmdScriptListRunning:
		running := c.executor.ListRunning()
		resultJSON, err := json.Marshal(map[string]any{
			"running": running,
			"count":   len(running),
		})
		if err != nil {
			return ipc.IPCCommandResult{
				CommandID: cmd.CommandID,
				Status:    "failed",
				Error:     fmt.Sprintf("marshal result: %v", err),
			}
		}

		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "completed",
			Result:    resultJSON,
		}
	}

	// This mirrors heartbeat.handleScriptInner's ScriptExecution — the daemon
	// re-marshals the raw command payload over IPC and this process rebuilds
	// the execution, so anything the daemon reads off the payload and this
	// site does not is silently lost for every runAs=user run.
	//
	// #4882: ScriptID and Parameters were exactly that. Without Parameters,
	// buildEnvironment emitted no BREEZE_PARAM_* and the placeholder renderer had
	// nothing to rewrite, so a parameterised script failed with its own
	// "parameter is required" error in user context while the identical run in
	// SYSTEM context succeeded. ParametersFromPayload is the one decoder both
	// sites now use.
	//
	// Two fields are deliberately absent:
	//
	//   - SecretEnv. BREEZE_VAR_* is a SYSTEM-context-only capability;
	//     runAsSupportsSecrets (#3409) refuses a secret-bearing runAs=user run
	//     on the daemon before it forwards anything, and the helper must not
	//     become a second delivery route for it.
	//   - RunAs. This process IS the target user, so the execution is already
	//     in the right context; forwarding runAs="user" would make
	//     executor.configureRunAs reject its own delivery.
	//   - AcknowledgedSecurityPatterns IS forwarded (#5129). The helper runs
	//     the same executor and therefore the same security validator, so
	//     omitting it would make an acknowledged script run in SYSTEM context
	//     and refuse in user context — exactly the #4882 asymmetry.
	script := executor.ScriptExecution{
		ID:                           cmd.CommandID,
		ScriptID:                     getStringOrDefault(payload, "scriptId", ""),
		ScriptType:                   getStringOrDefault(payload, "language", "bash"),
		Script:                       getStringOrDefault(payload, "content", ""),
		Parameters:                   executor.ParametersFromPayload(payload["parameters"]),
		Timeout:                      getIntOrDefault(payload, "timeoutSeconds", 300),
		AcknowledgedSecurityPatterns: tools.GetPayloadStringSlice(payload, "acknowledgedSecurityPatterns"),
	}

	result, err := c.executor.Execute(script)
	if err != nil && result == nil {
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     err.Error(),
		}
	}

	status := "completed"
	if result.ExitCode != 0 {
		status = "failed"
	}

	// #2698: extract from RAW stdout, BEFORE SanitizeOutput, exactly like the
	// main-agent local-executor path (handlers_script.go). This IS the raw
	// output — the helper is the process that actually ran the script — so
	// doing the extraction here, rather than after the IPC round trip, is
	// required: forwarding SanitizeOutput'd stdout to the main agent and
	// extracting there would corrupt any marker whose JSON contains a
	// token/secret/password-shaped key before extraction ever saw it,
	// silently degrading every runAs:user script to the pre-Wave-3 gap this
	// feature exists to close.
	customFields, cleanedStdout := executor.ExtractCustomFields(result.Stdout)
	if strings.Contains(cleanedStdout, executor.CustomFieldMarker) {
		// A marker-prefixed line survived extraction: rejected by one of
		// ExtractCustomFields' caps or unparseable. Left visible in stdout by
		// design; logged here too so it's diagnosable from agent logs, not just
		// by reading persisted script output.
		log.Warn("script printed a custom-field marker that was not applied (parse failure or cap exceeded)",
			"commandId", cmd.CommandID)
	}

	resultPayload := map[string]any{
		"exitCode": result.ExitCode,
		"stdout":   executor.SanitizeOutput(cleanedStdout),
		"stderr":   executor.SanitizeOutput(result.Stderr),
	}
	// #3525: a runAs=user script is killed by the HELPER's executor, so its
	// cancellation marker only reaches the server if it rides back over the IPC
	// hop. Omitted when absent so an uncancelled run's payload is unchanged.
	if result.Cancelled {
		resultPayload["cancelled"] = true
		resultPayload["cancelledByCommandId"] = result.CancelledByCommandID
	}
	if len(customFields) > 0 {
		resultPayload["customFieldWrites"] = map[string]any{
			"schemaVersion": 1,
			"fields":        customFields,
		}
	}

	resultJSON, err := json.Marshal(resultPayload)
	if err != nil {
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     fmt.Sprintf("marshal result: %v", err),
		}
	}

	return ipc.IPCCommandResult{
		CommandID: cmd.CommandID,
		Status:    status,
		Result:    resultJSON,
		Error:     result.Error,
	}
}

// executeProcess runs a direct command+args in user context (e.g. winget).
// Unlike executeScript, this does not go through the script executor — it runs
// the named binary directly and returns stdout/stderr/exitCode.
func (c *Client) executeProcess(cmd ipc.IPCCommand) ipc.IPCCommandResult {
	var payload map[string]any
	if err := json.Unmarshal(cmd.Payload, &payload); err != nil {
		return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: "invalid payload"}
	}

	name := getStringOrDefault(payload, "command", "")
	if name == "" {
		return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: "command is required"}
	}

	var args []string
	if raw, ok := payload["args"].([]any); ok {
		for _, a := range raw {
			if s, ok := a.(string); ok {
				args = append(args, s)
			}
		}
	}

	timeoutSec := getIntOrDefault(payload, "timeoutSeconds", 300)
	proc := procspawn.Command(name, args...)
	proc.Env = procoutput.ApplyEnv(os.Environ())

	var stdout, stderr bytes.Buffer
	proc.Stdout = &stdout
	proc.Stderr = &stderr
	hideWindow(proc)

	done := make(chan error, 1)
	if err := proc.Start(); err != nil {
		return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: fmt.Sprintf("start: %v", err)}
	}
	go func() { done <- proc.Wait() }()

	select {
	case err := <-done:
		exitCode := 0
		if err != nil {
			if exitErr, ok := err.(*osexec.ExitError); ok {
				exitCode = exitErr.ExitCode()
			} else {
				return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: fmt.Sprintf("wait: %v", err)}
			}
		}
		resultJSON, err := json.Marshal(map[string]any{
			"exitCode": exitCode,
			"stdout":   executor.SanitizeOutput(procoutput.BytesToUTF8(stdout.Bytes())),
			"stderr":   executor.SanitizeOutput(procoutput.BytesToUTF8(stderr.Bytes())),
		})
		if err != nil {
			return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: fmt.Sprintf("marshal result: %v", err)}
		}
		status := "completed"
		if exitCode != 0 {
			status = "failed"
		}
		return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: status, Result: resultJSON}
	case <-time.After(time.Duration(timeoutSec) * time.Second):
		if err := proc.Process.Kill(); err != nil {
			log.Warn("failed to kill timed-out process", "command", name, "error", err.Error())
		}
		<-done // reap the process
		return ipc.IPCCommandResult{CommandID: cmd.CommandID, Status: "failed", Error: fmt.Sprintf("timeout after %ds", timeoutSec)}
	}
}

// executeToolCommand runs screenshot/computer_action in the user session.
// These commands require a display (DXGI/GDI) and input APIs (SendInput)
// that are only available in user sessions, not Session 0 (service).
//
// When a WebRTC desktop session is active, the capture function reuses the
// session's existing capturer instead of creating a standalone one. This
// prevents the standalone capturer's Close() from destroying shared global
// capture state (DXGI duplication on Windows, ScreenCaptureKit filter on
// macOS), which would kill the viewer's stream.
func (c *Client) executeToolCommand(cmd ipc.IPCCommand) ipc.IPCCommandResult {
	var payload map[string]any
	if err := json.Unmarshal(cmd.Payload, &payload); err != nil {
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     "invalid payload",
		}
	}

	// Build a CaptureFunc that borrows the active WebRTC session's capturer.
	// Returns an error (triggering fallback) if no session is active.
	capFn := func(displayIndex int) (*image.RGBA, int, int, error) {
		return c.desktopMgr.captureScreenshot(displayIndex)
	}

	var toolResult tools.CommandResult
	switch cmd.Type {
	case tools.CmdTakeScreenshot:
		toolResult = tools.TakeScreenshotWithCapture(payload, capFn)
	case tools.CmdComputerAction:
		toolResult = tools.ComputerActionWithCapture(payload, capFn)
	default:
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     fmt.Sprintf("unsupported tool command: %s", cmd.Type),
		}
	}

	resultJSON, err := json.Marshal(toolResult)
	if err != nil {
		return ipc.IPCCommandResult{
			CommandID: cmd.CommandID,
			Status:    "failed",
			Error:     fmt.Sprintf("marshal tool result: %v", err),
		}
	}

	return ipc.IPCCommandResult{
		CommandID: cmd.CommandID,
		Status:    toolResult.Status,
		Result:    resultJSON,
		Error:     toolResult.Error,
	}
}

// handleNotify shows a desktop notification and replies on the same envelope id.
//
// A request carrying Actions is an interactive PROMPT rather than an
// announcement: it renders a native modal dialog and the daemon is blocked
// waiting for the clicked label (sessionbroker.RequestNotificationDecision). A
// request with no Actions keeps the fire-and-forget toast path exactly as it was
// — that is the #3197 reboot warning ladder, which must never become a modal
// dialog in the user's face.
//
// Because the daemon now WAITS, this guarantees a reply on every exit path, the
// way handleConsentRequest does. handleNotify is dispatched via safeGo
// (commandLoop), which recovers panics but sends nothing back, and the most
// panic-prone code below is the raw user32 syscall in the Windows dialog. Silence
// is not fatal here — an unanswered prompt means "proceed as scheduled" — but it
// would cost a full prompt timeout of dead air on a rung that had something to
// say.
func (c *Client) handleNotify(env *ipc.Envelope) {
	replied := false
	defer func() {
		if r := recover(); r != nil {
			log.Error("notify handler panicked", "id", env.ID, "panic", fmt.Sprintf("%v", r))
			_ = c.conn.SendError(env.ID, ipc.TypeNotifyResult, "notify handler panicked")
			return
		}
		if !replied {
			_ = c.conn.SendError(env.ID, ipc.TypeNotifyResult, "notify handler produced no result")
		}
	}()

	var req ipc.NotifyRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid notify payload", "error", err)
		if sendErr := c.conn.SendError(env.ID, ipc.TypeNotifyResult, fmt.Sprintf("invalid payload: %v", err)); sendErr != nil {
			log.Warn("failed to send notify error", "error", sendErr)
		}
		replied = true // terminal error reply already sent; don't double-send in the defer
		return
	}
	req = sanitizeNotifyRequest(req)

	var result ipc.NotifyResult
	if len(req.Actions) > 0 {
		clicked, shown := showNotifyPrompt(req)
		if shown {
			result = ipc.NotifyResult{Delivered: true, ActionClicked: clicked}
		} else {
			// No dialog could be put on screen. The user still has to be TOLD:
			// the #3197 always-warn invariant does not depend on the prompt, so
			// fall back to the plain toast this rung would otherwise have shown.
			result = ipc.NotifyResult{Delivered: showNotification(req)}
		}
	} else {
		// A notice the user must see (FallbackDialog, #6864) becomes a dialog
		// when the toast fails; any other notice stays toast-only.
		result = ipc.NotifyResult{Delivered: showNotificationWithFallback(req)}
	}

	if err := c.conn.SendTyped(env.ID, ipc.TypeNotifyResult, result); err != nil {
		log.Warn("failed to send notify result", "id", env.ID, "error", err)
		return
	}
	replied = true
}

func (c *Client) handlePamDialog(env *ipc.Envelope) {
	// Always answer, so the agent learns the dialog failed instead of waiting
	// out its round-trip timeout (goTracked only logs a panic).
	defer func() {
		if r := recover(); r != nil {
			log.Error("PAM dialog handler panicked", "id", env.ID, "panic", fmt.Sprintf("%v", r))
			if err := c.conn.SendError(env.ID, ipc.TypePamDialogResult, "PAM dialog handler panicked"); err != nil {
				log.Warn("failed to send PAM dialog panic response", "id", env.ID, "error", err)
			}
		}
	}()

	// Same invariant as pam_dismiss_consent and pam_close_dialog: the broker
	// sends this only to the SYSTEM helper with the pam scope, and the helper
	// holds to it locally too (#3177).
	if c.role != ipc.HelperRoleSystem || !c.hasScope(ipc.ScopePam) {
		log.Warn("pam: refusing pam_request_dialog on a helper without SYSTEM role and pam scope",
			"id", env.ID, "role", string(c.role), "scopes", c.scopes)
		if err := c.conn.SendError(env.ID, ipc.TypePamDialogResult, "pam_request_dialog requires SYSTEM helper with pam scope"); err != nil {
			log.Warn("failed to send unauthorized PAM dialog response", "id", env.ID, "error", err)
		}
		return
	}

	var req ipc.PamRequestDialog
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid PAM dialog payload", "error", err)
		if sendErr := c.conn.SendError(env.ID, ipc.TypePamDialogResult, fmt.Sprintf("invalid payload: %v", err)); sendErr != nil {
			log.Warn("failed to send PAM dialog error", "error", sendErr)
		}
		return
	}

	// Registered so pam_close_dialog can take the window down before the
	// agent dismisses consent.exe on a deny (#10370).
	ctx, cancel := context.WithCancel(context.Background())
	open := c.pamDialogs.open(env.ID, cancel)
	result, showErr := func() (ipc.PamDialogResult, error) {
		defer func() {
			c.pamDialogs.finish(env.ID, open)
			cancel()
		}()
		result, err := showPamDialogFn(ctx, req)
		if err == nil && ctx.Err() != nil {
			// The agent closed the dialog, so what the window reports is not
			// the user's answer.
			return ipc.PamDialogResult{}, fmt.Errorf("the agent closed the elevation dialog: %w", ctx.Err())
		}
		return result, err
	}()
	if showErr != nil {
		// Not shown, or broken while open: answer with an error so the agent
		// records a dialog failure, never a user decision or a timeout
		// (#3177).
		log.Error("pam: elevation dialog got no answer from the user", "id", env.ID, "error", showErr.Error())
		if err := c.conn.SendError(env.ID, ipc.TypePamDialogResult, "PAM dialog failed: "+showErr.Error()); err != nil {
			log.Warn("failed to send PAM dialog error", "id", env.ID, "error", err)
		}
		return
	}
	if err := c.conn.SendTyped(env.ID, ipc.TypePamDialogResult, result); err != nil {
		log.Warn("failed to send PAM dialog result", "id", env.ID, "error", err)
	}
}

func (c *Client) handlePamDismissConsent(env *ipc.Envelope) {
	defer func() {
		if r := recover(); r != nil {
			log.Error("PAM dismiss handler panicked", "id", env.ID, "panic", fmt.Sprintf("%v", r))
			if err := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, "PAM dismiss handler panicked"); err != nil {
				log.Warn("failed to send PAM dismiss panic response", "id", env.ID, "error", err)
			}
		}
	}()

	if c.role != ipc.HelperRoleSystem || !c.hasScope(ipc.ScopePam) {
		if err := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, "pam_dismiss_consent requires SYSTEM helper with pam scope"); err != nil {
			log.Warn("failed to send unauthorized PAM dismiss response", "id", env.ID, "error", err)
		}
		return
	}

	var req ipc.PamDismissConsentRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		if sendErr := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, fmt.Sprintf("invalid payload: %v", err)); sendErr != nil {
			log.Warn("failed to send PAM dismiss payload error", "id", env.ID, "error", sendErr)
		}
		return
	}
	if req.DeadlineUnixMs <= 0 {
		if err := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, "invalid PAM dismiss deadline"); err != nil {
			log.Warn("failed to send PAM dismiss deadline error", "id", env.ID, "error", err)
		}
		return
	}
	deadline := time.UnixMilli(req.DeadlineUnixMs)
	if !deadline.After(time.Now()) {
		if err := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, "PAM dismiss deadline expired"); err != nil {
			log.Warn("failed to send expired PAM dismiss response", "id", env.ID, "error", err)
		}
		return
	}

	if req.Instance != nil && !req.Instance.Valid() {
		if err := c.conn.SendError(env.ID, ipc.TypePamDismissConsentResult, "invalid PAM consent instance"); err != nil {
			log.Warn("failed to send PAM dismiss instance error", "id", env.ID, "error", err)
		}
		return
	}

	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	result := dismissPamConsent(ctx, newPamActuator(), req.Instance)
	if err := c.conn.SendTyped(env.ID, ipc.TypePamDismissConsentResult, ipc.PamDismissConsentResult{
		Success:       result.Success,
		Reason:        result.Reason,
		DetailMessage: result.DetailMessage,
	}); err != nil {
		log.Warn("failed to send PAM dismiss result", "id", env.ID, "error", err)
	}
}

// reasonTargetedDismissUnsupported is reported when a targeted dismissal reaches
// an actuator that cannot target one consent.exe. Nothing is pressed.
const reasonTargetedDismissUnsupported = "targeted_dismiss_unsupported"

// dismissPamConsent runs the untargeted Dismiss, or — when the
// agent named a consent.exe instance (#8995) — dismisses only that instance. A
// targeted request never falls back to the untargeted Escape, which would
// cancel whichever UAC prompt happened to be found first.
func dismissPamConsent(ctx context.Context, actuator pamactuator.Actuator, instance *ipc.PamConsentInstance) pamactuator.Result {
	if instance == nil {
		return actuator.Dismiss(ctx)
	}
	targeted, ok := actuator.(pamactuator.InstanceDismisser)
	if !ok {
		return pamactuator.Result{Success: false, Reason: reasonTargetedDismissUnsupported,
			DetailMessage: "this PAM actuator cannot dismiss a specific consent.exe instance"}
	}
	return targeted.DismissInstance(ctx, pamactuator.ConsentInstance{
		PID:       instance.PID,
		CreatedAt: time.Unix(0, instance.CreatedUnixNano),
	})
}

// supportsTargetedPamDismissForAuth is advertised at auth: only the SYSTEM
// helper handles pam_dismiss_consent, and it honours Instance (#8995).
func supportsTargetedPamDismissForAuth(role ipc.HelperRole) bool {
	return role == ipc.HelperRoleSystem
}

func (c *Client) handleTrayUpdate(env *ipc.Envelope) {
	var update ipc.TrayUpdate
	if err := json.Unmarshal(env.Payload, &update); err != nil {
		log.Warn("invalid tray update payload", "error", err)
		return
	}
	updateTray(update)
	log.Debug("tray update applied", "status", update.Status)
}

func (c *Client) handleDesktopStart(env *ipc.Envelope) {
	var req ipc.DesktopStartRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid desktop_start payload", "error", err)
		if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopStart, fmt.Sprintf("invalid payload: %v", err)); sendErr != nil {
			log.Warn("failed to send desktop_start error", "error", sendErr)
		}
		return
	}
	if err := validateDesktopStartRequest(&req); err != nil {
		log.Warn("invalid desktop_start request", "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopStart, err.Error()); sendErr != nil {
			log.Warn("failed to send desktop_start error", "error", sendErr)
		}
		return
	}

	// Start fence, checked before ANY side effect: a superseded or
	// post-terminal start must not reach capture even in the helper.
	if d := c.desktopFence.admitStart(req.SessionID, req.StartGeneration); !d.admitted {
		log.Warn("refusing desktop_start at the helper start fence",
			"sessionId", req.SessionID, "generation", req.StartGeneration, "reason", d.reason)
		if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopStart,
			fmt.Sprintf("desktop_start refused by the helper start fence: %s", d.reason)); sendErr != nil {
			log.Warn("failed to send desktop_start error", "error", sendErr)
		}
		return
	}

	log.Info("starting desktop session via IPC",
		"sessionId", req.SessionID,
		"displayIndex", req.DisplayIndex,
	)

	resp, err := c.desktopMgr.startSession(&req)
	if err != nil {
		log.Warn("desktop session start failed", "sessionId", req.SessionID, "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopStart, err.Error()); sendErr != nil {
			log.Warn("failed to send desktop_start error", "error", sendErr)
		}
		return
	}

	if err := c.conn.SendTyped(env.ID, ipc.TypeDesktopStart, resp); err != nil {
		log.Warn("failed to send desktop_start response", "error", err)
		c.desktopMgr.stopSession(req.SessionID)
	}
}

// handleDesktopLeaseUpdate applies the control plane's answer to one of this
// helper's lease renewals, forwarded by the service.
//
// A revocation is recorded on the session's lease state, which the helper's own
// watchdog acts on immediately — the local watchdog stays authoritative either
// way, stopping the session at expiresAt+grace or the hard deadline even if the
// service never answers again.
func (c *Client) handleDesktopLeaseUpdate(env *ipc.Envelope) {
	var update ipc.DesktopLeaseUpdate
	if err := json.Unmarshal(env.Payload, &update); err != nil {
		log.Warn("invalid desktop_lease_update payload", "error", err)
		return
	}
	if !helperDesktopSessionIDPattern.MatchString(update.SessionID) {
		log.Warn("invalid desktop_lease_update sessionId", "sessionId", update.SessionID)
		return
	}
	if update.Revoked {
		log.Warn("desktop session revoked by the control plane",
			"sessionId", update.SessionID, "reason", update.Reason)
	}
	c.desktopMgr.mgr.ApplyLeaseUpdate(update)
}

// wireDesktopICETrickle sends the desktop manager's late local candidates
// to the service, which relays them to the API (#9182). Sent in order on
// pion's serial candidate callback; nothing is sent before the service's
// desktop_ice_trickle_begin.
func (c *Client) wireDesktopICETrickle() {
	c.desktopMgr.mgr.OnLocalICECandidate = func(sessionID, startGeneration string, cand desktop.LocalICECandidate) {
		notice := localICECandidateNotice(sessionID, startGeneration, cand)
		if err := c.conn.SendTyped("desk-ice-"+sessionID, ipc.TypeDesktopLocalICECandidate, notice); err != nil {
			log.Warn("failed to send desktop ICE candidate via IPC", "session", sessionID, "seq", cand.Seq, "error", err)
		}
	}
}

func (c *Client) handleDesktopICETrickleBegin(env *ipc.Envelope) {
	var req ipc.DesktopICETrickleBegin
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid desktop_ice_trickle_begin payload", "error", err)
		return
	}
	if err := c.desktopMgr.beginICETrickle(req); err != nil {
		// The service sends begin only after this helper's start succeeded,
		// so a refusal means the session is already gone or the request is
		// bad; either way its late candidates stay local.
		log.Warn("desktop ICE trickle not started; late candidates will not reach the viewer",
			"sessionId", req.SessionID, "generation", req.StartGeneration, "reason", err.Error())
	}
}

func (c *Client) handleDesktopRemoteICECandidate(env *ipc.Envelope) {
	var req ipc.DesktopRemoteICECandidate
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid desktop_remote_ice_candidate payload", "error", err)
		return
	}
	if err := c.desktopMgr.addRemoteICECandidate(req); err != nil {
		if errors.Is(err, desktop.ErrNoICESession) || errors.Is(err, desktop.ErrStaleICEGeneration) {
			log.Debug("dropping relayed viewer ICE candidate", "sessionId", req.SessionID, "reason", err.Error())
			return
		}
		log.Warn("failed to apply relayed viewer ICE candidate", "sessionId", req.SessionID, "error", err.Error())
	}
}

func (c *Client) handleDesktopStop(env *ipc.Envelope) {
	var req ipc.DesktopStopRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		log.Warn("invalid desktop_stop payload", "error", err)
		return
	}
	if err := validateDesktopStopRequest(&req); err != nil {
		log.Warn("invalid desktop_stop request", "error", err.Error())
		return
	}

	log.Info("stopping desktop session via IPC", "sessionId", req.SessionID)
	// The tombstone goes in FIRST and unconditionally — including for a
	// session this helper never started. A stop can overtake the start it was
	// meant to cancel; before this, an unknown-session stop was a no-op here
	// and the late start then ran.
	c.desktopFence.noteStop(req.SessionID, req.TerminalGeneration)
	c.desktopMgr.stopSession(req.SessionID)

	// Reply to unblock SendCommand on the broker side
	if err := c.conn.SendTyped(env.ID, ipc.TypeDesktopStop, map[string]any{"stopped": true}); err != nil {
		log.Warn("failed to send desktop_stop response", "error", err)
	}
}

// handleDesktopFenceSync seeds this helper with the service's start fence and
// acknowledges. The service waits for that acknowledgement before sending any
// generation-bearing start, so a freshly connected helper can never admit a
// start using less knowledge than the service already has.
func (c *Client) handleDesktopFenceSync(env *ipc.Envelope) {
	var sync ipc.DesktopFenceSync
	if err := json.Unmarshal(env.Payload, &sync); err != nil {
		log.Warn("invalid desktop_fence_sync payload", "error", err)
		if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopFenceSync, "invalid payload"); sendErr != nil {
			log.Warn("failed to send desktop_fence_sync error", "error", sendErr)
		}
		return
	}
	for id := range sync.Sessions {
		if !helperDesktopSessionIDPattern.MatchString(id) {
			log.Warn("dropping desktop_fence_sync with an invalid session id", "sessionId", id)
			if sendErr := c.conn.SendError(env.ID, ipc.TypeDesktopFenceSync, "invalid sessionId"); sendErr != nil {
				log.Warn("failed to send desktop_fence_sync error", "error", sendErr)
			}
			return
		}
	}
	c.desktopFence.applySync(sync)
	log.Info("desktop start fence synced from the service", "sessions", len(sync.Sessions))
	if err := c.conn.SendTyped(env.ID, ipc.TypeDesktopFenceSync, map[string]any{"synced": len(sync.Sessions)}); err != nil {
		log.Warn("failed to send desktop_fence_sync response", "error", err)
	}
}

func (c *Client) handleDesktopInput(env *ipc.Envelope) {
	log.Debug("desktop_input received (not yet implemented)")
}

func (c *Client) handleConsoleUserChanged(env *ipc.Envelope) {
	var payload ipc.ConsoleUserChangedPayload
	if err := json.Unmarshal(env.Payload, &payload); err != nil {
		log.Warn("invalid console_user_changed payload", "error", err)
		return
	}
	atLoginWindow := payload.Username == "loginwindow"
	log.Info("console user changed, updating input mode",
		"username", payload.Username, "atLoginWindow", atLoginWindow)
	c.desktopMgr.setAtLoginWindow(atLoginWindow)

	// The sessions of a Mac are hosted here, so only this process can tell
	// their viewers (#15058). At a logout the service closes this helper soon
	// after, and a viewer needs its session to move to VNC.
	switch {
	case atLoginWindow:
		c.desktopMgr.mgr.BroadcastDesktopState("loginwindow", "")
	case payload.Username != "":
		c.desktopMgr.mgr.BroadcastDesktopState("user_session", payload.Username)
	}
}

func (c *Client) handleClipboardGet(env *ipc.Envelope) {
	c.handleClipboardGetWithProvider(env, clipboard.NewSystemClipboard())
}

func (c *Client) handleClipboardSet(env *ipc.Envelope) {
	c.handleClipboardSetWithProvider(env, clipboard.NewSystemClipboard())
}

func (c *Client) handleClipboardGetWithProvider(env *ipc.Envelope, provider clipboard.Provider) {
	content, err := provider.GetContent()
	if err != nil {
		log.Warn("clipboard_get failed", "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeClipboardData, err.Error()); sendErr != nil {
			log.Warn("failed to send clipboard_get error", "error", sendErr)
		}
		return
	}
	if err := clipboard.ValidateContent(content); err != nil {
		log.Warn("clipboard_get rejected oversized content", "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeClipboardData, err.Error()); sendErr != nil {
			log.Warn("failed to send clipboard_get error", "error", sendErr)
		}
		return
	}

	payload := map[string]any{
		"type":        string(content.Type),
		"text":        content.Text,
		"rtf":         content.RTF,
		"image":       content.Image,
		"imageFormat": content.ImageFormat,
	}
	if err := c.conn.SendTyped(env.ID, ipc.TypeClipboardData, payload); err != nil {
		log.Warn("failed to send clipboard_get response", "error", err)
	}
}

func (c *Client) handleClipboardSetWithProvider(env *ipc.Envelope, provider clipboard.Provider) {
	var payload struct {
		Type        string `json:"type"`
		Text        string `json:"text,omitempty"`
		RTF         []byte `json:"rtf,omitempty"`
		Image       []byte `json:"image,omitempty"`
		ImageFormat string `json:"imageFormat,omitempty"`
	}
	if err := json.Unmarshal(env.Payload, &payload); err != nil {
		log.Warn("invalid clipboard_set payload", "error", err)
		if sendErr := c.conn.SendError(env.ID, ipc.TypeClipboardSet, fmt.Sprintf("invalid payload: %v", err)); sendErr != nil {
			log.Warn("failed to send clipboard_set error", "error", sendErr)
		}
		return
	}

	content := clipboard.Content{
		Type:        clipboard.ContentType(payload.Type),
		Text:        payload.Text,
		RTF:         payload.RTF,
		Image:       payload.Image,
		ImageFormat: payload.ImageFormat,
	}
	if err := clipboard.ValidateContent(content); err != nil {
		log.Warn("clipboard_set rejected oversized content", "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeClipboardSet, err.Error()); sendErr != nil {
			log.Warn("failed to send clipboard_set error", "error", sendErr)
		}
		return
	}
	if err := provider.SetContent(content); err != nil {
		log.Warn("clipboard_set failed", "error", err.Error())
		if sendErr := c.conn.SendError(env.ID, ipc.TypeClipboardSet, err.Error()); sendErr != nil {
			log.Warn("failed to send clipboard_set error", "error", sendErr)
		}
		return
	}

	if err := c.conn.SendTyped(env.ID, ipc.TypeClipboardSet, map[string]any{"ok": true}); err != nil {
		log.Warn("failed to send clipboard_set response", "error", err)
	}
}

// requestSASViaIPC sends a sas_request to the service process via IPC.
// The service (SCM-registered) is the preferred process for SendSAS(FALSE).
// Route through IPC first for the most reliable SAS invocation.
func (c *Client) requestSASViaIPC() error {
	reqID := fmt.Sprintf("sas-%d", c.sasReqSeq.Add(1))
	respCh := c.registerPendingResponse(reqID)
	// defer unregister is safe even after resolvePendingResponse:
	// resolvePendingResponse deletes the entry from c.pending before closing
	// the channel, so unregisterPendingResponse will find nil and skip close.
	defer c.unregisterPendingResponse(reqID)

	req := ipc.SASRequest{
		WinSessionID: currentWinSessionID(),
	}
	if err := c.conn.SendTyped(reqID, ipc.TypeSASRequest, req); err != nil {
		return fmt.Errorf("IPC sas_request send failed: %w", err)
	}
	log.Info("SAS request sent to service via IPC", "id", reqID)

	select {
	case <-c.stopChan:
		return errors.New("IPC stopped while waiting for SAS response")
	case env, ok := <-respCh:
		if !ok || env == nil {
			return errors.New("IPC closed while waiting for SAS response")
		}
		if env.Error != "" {
			return fmt.Errorf("SAS response error: %s", env.Error)
		}
		var resp ipc.SASResponse
		if err := json.Unmarshal(env.Payload, &resp); err != nil {
			return fmt.Errorf("invalid SAS response payload: %w", err)
		}
		if !resp.OK {
			if resp.Error != "" {
				return errors.New(resp.Error)
			}
			return errors.New("SAS request rejected by service")
		}
		return nil
	case <-time.After(8 * time.Second):
		return errors.New("timed out waiting for SAS response from service")
	}
}

func computeSelfHash() (string, error) {
	exePath, err := os.Executable()
	if err != nil {
		return "", err
	}
	exePath, err = filepath.EvalSymlinks(exePath)
	if err != nil {
		return "", err
	}
	file, err := os.Open(exePath)
	if err != nil {
		return "", err
	}
	defer file.Close()
	return hashReaderSHA256(file)
}

func hashReaderSHA256(r io.Reader) (string, error) {
	hasher := sha256.New()
	if _, err := io.Copy(hasher, r); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func detectDisplayEnv() string {
	if runtime.GOOS == "windows" {
		return "windows"
	}
	if runtime.GOOS == "darwin" {
		return "quartz"
	}
	if display := os.Getenv("WAYLAND_DISPLAY"); display != "" {
		return "wayland:" + display
	}
	if display := os.Getenv("DISPLAY"); display != "" {
		return "x11:" + display
	}
	return ""
}

// linuxSessionBackendRegistered reports whether a capture backend for the
// Linux desktop helper's session is compiled in and registered: the desktop
// session backend registry (#12117), where only the Linux desktop helper
// process registers one. A variable so tests can stand in for it.
var linuxSessionBackendRegistered = desktop.SessionBackendRegistered

func detectCapabilities(binaryKind, desktopContext string) ipc.Capabilities {
	return detectCapabilitiesForOS(runtime.GOOS, binaryKind, desktopContext, detectDisplayEnv())
}

// detectCapabilitiesForOS is detectCapabilities with the platform and the
// display server passed in, so every platform's decision is testable.
func detectCapabilitiesForOS(goos, binaryKind, desktopContext, display string) ipc.Capabilities {
	hasDisplay := display != ""

	caps := ipc.Capabilities{
		CanNotify:     hasDisplay,
		CanTray:       hasDisplay,
		CanCapture:    hasDisplay,
		CanClipboard:  hasDisplay && clipboardSupported(),
		DisplayServer: display,
	}

	if binaryKind == ipc.HelperBinaryDesktopHelper {
		caps.CanNotify = false
		caps.CanTray = false
		caps.CanClipboard = false
		if goos == "linux" && !linuxSessionBackendRegistered() {
			// The Linux desktop helper captures only through a registered
			// session backend; without one it must not offer capture.
			caps.CanCapture = false
		}
		if goos == "darwin" {
			// A permission check: it never captures (#8390) and never calls
			// ScreenCaptureKit (#8058). A session may try unless access is
			// known to be denied; its own capture is the precise check, and
			// the backend is chosen when it opens its capturer.
			access := checkCaptureAccessFn(desktop.CaptureConfig{DesktopContext: desktopContext})
			caps.CanCapture = access.CanCapture()
			if !caps.CanCapture {
				log.Warn("desktop helper cannot capture: Screen Recording access denied",
					"context", desktopContext, "reason", access.Reason)
			}
		}
	}

	return caps
}

func isTimeout(err error) bool {
	var netErr net.Error
	if errors.As(err, &netErr) {
		return netErr.Timeout()
	}
	return false
}

func getStringOrDefault(m map[string]any, key, def string) string {
	if v, ok := m[key].(string); ok {
		return v
	}
	return def
}

// defaultCancelGraceSeconds mirrors the agent-side default when a script_cancel
// payload omits graceSeconds. executor.Cancel clamps it to 0..MaxGraceSeconds.
const defaultCancelGraceSeconds = 5

func getIntOrDefault(m map[string]any, key string, def int) int {
	if v, ok := m[key].(float64); ok {
		return int(v)
	}
	return def
}
