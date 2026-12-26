package ipc

import (
	"encoding/json"
	"fmt"
	"time"
)

// Message type constants for IPC communication.
const (
	TypeAuthRequest   = "auth_request"
	TypeAuthResponse  = "auth_response"
	TypeCommand       = "command"
	TypeCommandResult = "command_result"
	TypePing          = "ping"
	TypePong          = "pong"
	TypeCapabilities  = "capabilities"
	TypeDisconnect    = "disconnect"

	// Phase 2: Notifications + Tray
	TypeNotify       = "notify"
	TypeNotifyResult = "notify_result"
	TypeTrayUpdate   = "tray_update"
	TypeTrayAction   = "tray_action"

	// PAM approval and consent dismissal
	TypePamRequestDialog        = "pam_request_dialog"
	TypePamDialogResult         = "pam_dialog_result"
	TypePamDismissConsent       = "pam_dismiss_consent"
	TypePamDismissConsentResult = "pam_dismiss_consent_result"
	TypePamCloseDialog          = "pam_close_dialog"
	TypePamCloseDialogResult    = "pam_close_dialog_result"

	// Phase 4: Desktop + Clipboard
	TypeDesktopStart  = "desktop_start"
	TypeDesktopFrame  = "desktop_frame"
	TypeDesktopInput  = "desktop_input"
	TypeDesktopStop   = "desktop_stop"
	TypeClipboardGet  = "clipboard_get"
	TypeClipboardData = "clipboard_data"
	TypeClipboardSet  = "clipboard_set"

	// SAS (Secure Attention Sequence) — helper requests service to invoke SendSAS
	TypeSASRequest  = "sas_request"
	TypeSASResponse = "sas_response"

	// Desktop peer disconnected — helper notifies service when WebRTC drops
	TypeDesktopPeerDisconnected = "desktop_peer_disconnected"
	// helper -> agent, once per desktop session at teardown: what crossed the
	// clipboard channel, for the central audit log (#1012).
	TypeDesktopClipboardSummary = "desktop_clipboard_summary"
	// TypeDesktopSessionAudio: a session's sound went on or off (helper to service).
	TypeDesktopSessionAudio = "desktop_session_audio"
	// Clipboard read through the user helper (#8393). A desktop session hosted
	// by the Windows system helper runs as SYSTEM, which cannot read registered
	// clipboard formats (PNG, JFIF) the logged-on user copied. The helper asks
	// the service (desktop_clipboard_read), the service reads through the
	// user-role helper in the same Windows session and answers
	// (desktop_clipboard_read_result).
	TypeDesktopClipboardRead       = "desktop_clipboard_read"        // helper -> agent
	TypeDesktopClipboardReadResult = "desktop_clipboard_read_result" // agent -> helper

	// Console user changed — agent notifies helpers to switch input mode
	TypeConsoleUserChanged = "console_user_changed"

	// Launch a process as the logged-in user (sent to user-role helper)
	TypeLaunchProcess = "launch_process"
	TypeLaunchResult  = "launch_result"

	// TCC (Transparency, Consent, Control) permission status from macOS helpers
	TypeTCCStatus = "tcc_status"

	// Watchdog
	TypeWatchdogPing          = "watchdog_ping"
	TypeWatchdogPong          = "watchdog_pong"
	TypeShutdownIntent        = "shutdown_intent"
	TypeTokenUpdate           = "token_update"
	TypeHelperTokenUpdate     = "helper_token_update" // sent to the Assist helper
	TypeWatchdogCommand       = "watchdog_command"
	TypeWatchdogCommandResult = "watchdog_command_result"
	TypeStateSync             = "state_sync"

	// Tamper protection (v2 — defined, not implemented)
	TypeIntegrityCheck  = "integrity_check"
	TypeIntegrityResult = "integrity_result"
	TypeTamperAlert     = "tamper_alert"

	// TypePreAuthReject is sent by the broker to a connecting helper when
	// the connection is rejected BEFORE the auth-request/auth-response
	// exchange (e.g. rate limit, peer credential failure, max connections
	// exceeded, or binary path unknown). Distinct from AuthResponse so the
	// helper can differentiate "never got to auth" from "auth was rejected".
	TypePreAuthReject = "pre_auth_reject"

	// Endpoint messaging (#8293 W1). agent -> assist helper: show / pull a
	// persistent branded message card. helper -> agent: the card was drawn
	// (correlated reply to message_show; unsolicited after a replay), the user
	// acknowledged it, or it closed without an ack (user or expiry). All need
	// ScopeMessaging. New typ values only — the envelope framing is unchanged.
	TypeMessageShow      = "message_show"
	TypeMessageRetract   = "message_retract"
	TypeMessagePresented = "message_presented"
	TypeMessageAck       = "message_ack"
	TypeMessageDismissed = "message_dismissed"

	// Desktop revocation-lease bridge. A helper-hosted session's SessionManager
	// has no command WebSocket of its own, so its lease renewals travel over
	// IPC: the helper asks (desktop_lease_renew), the agent turns that into a
	// renew on the command socket, and forwards the control plane's answer back
	// (desktop_lease_update). Without this bridge a helper-hosted session
	// renews nothing and dies at expiresAt+grace.
	TypeDesktopLeaseRenew  = "desktop_lease_renew"  // helper -> agent
	TypeDesktopLeaseUpdate = "desktop_lease_update" // agent -> helper

	// Start fence. The service seeds a connecting helper with its
	// fence (desktop_fence_sync) and the helper acknowledges, so a start
	// carrying a generation is never admitted by a helper that has not yet
	// learned what the service already knows.
	TypeDesktopFenceSync = "desktop_fence_sync" // agent -> helper

	// Trickle ICE for helper-hosted desktop sessions (#9182). The helper
	// queues the local candidates it gathers after its answer until the
	// service, having recorded it as the session's owner, sends
	// desktop_ice_trickle_begin; it then sends each one (and the
	// end-of-gathering marker) as desktop_local_ice_candidate. Viewer
	// candidates the API relays come back as desktop_remote_ice_candidate.
	TypeDesktopICETrickleBegin    = "desktop_ice_trickle_begin"    // agent -> helper
	TypeDesktopLocalICECandidate  = "desktop_local_ice_candidate"  // helper -> agent
	TypeDesktopRemoteICECandidate = "desktop_remote_ice_candidate" // agent -> helper

	// Remote-session consent + banner
	TypeConsentRequest = "consent_request"
	TypeConsentResult  = "consent_result"
	TypeBannerShow     = "banner_show"
	TypeBannerHide     = "banner_hide"

	// Consent protocol v2 (ConsentProtocolVersion). consent_presented is sent
	// by the helper, on the consent_request's envelope ID, once the prompt is
	// on screen; its countdown starts then. consent_cancel is a
	// fire-and-forget from the agent telling the helper to take down a prompt
	// whose answer is no longer awaited.
	TypeConsentPresented = "consent_presented"
	TypeConsentCancel    = "consent_cancel"
)

// ConsentProtocolVersion is the consent prompt exchange a helper advertises in
// AuthRequest.ConsentProtocolVersion and the agent stamps on ConsentRequest.
//
//   - 1 (implicit, field absent): the helper replies {"decision":"allow"|"deny"}
//     on a click. It cannot say whether the prompt was ever shown, and a
//     native v1 helper answered "allow" when its countdown expired under a
//     proceed policy.
//   - 2: the helper first confirms the prompt is on screen (consent_presented
//     {nonce}), then sends exactly one terminal consent_result {nonce,
//     outcome} where outcome is one of the ConsentOutcome* values. It never
//     turns an expired countdown into a decision.
const ConsentProtocolVersion = 2

// Terminal consent outcomes a v2 helper reports in ConsentResult.Outcome.
const (
	ConsentOutcomeGranted          = "granted"           // the user clicked Allow
	ConsentOutcomeDenied           = "denied"            // the user clicked Deny (or dismissed the prompt)
	ConsentOutcomePresentedExpired = "presented_expired" // the prompt was shown and its countdown ran out
	ConsentOutcomeUnavailable      = "unavailable"       // the prompt could not be shown
)

// PreAuthReject codes identify why the broker rejected a connection.
// Callers can switch on these programmatically without parsing Reason.
const (
	PreAuthCodeRateLimited       = "rate_limited"
	PreAuthCodeBinaryPathUnknown = "binary_path_unknown"
	PreAuthCodeMaxConnsExceeded  = "max_conns_exceeded"
	PreAuthCodeCredCheckFailed   = "cred_check_failed"
)

// PreAuthReject is the payload sent with TypePreAuthReject. Permanent=true
// signals the helper that retrying will not help — the helper should exit
// and let the lifecycle manager (on the parent side) decide when to retry.
type PreAuthReject struct {
	Code      string `json:"code"`
	Reason    string `json:"reason,omitempty"`
	Permanent bool   `json:"permanent,omitempty"`
}

// MaxMessageSize is the maximum size of a JSON IPC message (16MB).
const MaxMessageSize = 16 * 1024 * 1024

// MaxBinaryFrameSize is the maximum size of a binary channel frame (4MB).
const MaxBinaryFrameSize = 4 * 1024 * 1024

// ProtocolVersion is the current IPC protocol version.
const ProtocolVersion = 1

// Envelope is the wire-format wrapper for all IPC messages.
type Envelope struct {
	ID      string          `json:"id"`
	Seq     uint64          `json:"seq"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
	Error   string          `json:"error,omitempty"`
	HMAC    string          `json:"hmac"`
}

// HelperRole identifies a connecting helper process and gates its scopes. It is
// a named string so signatures and struct fields can state intent and so
// conversions are forced at the wire/CLI boundary; it still marshals as a plain
// JSON string. Note that a named string type does NOT give exhaustiveness —
// HelperRole("sytem") still compiles — so the spawnable allow-list, the
// fail-closed switch defaults, and scopesForRole remain the real safety gates.
type HelperRole string

// Helper role constants identify connecting helper processes and gate their scopes.
const (
	HelperRoleSystem   HelperRole = "system"
	HelperRoleUser     HelperRole = "user"
	HelperRoleWatchdog HelperRole = "watchdog"
	HelperRoleAssist   HelperRole = "assist" // Breeze Assist Tauri helper; receives helper token only
)

// Scope constants identify the capabilities granted to a helper session.
const (
	ScopeAssist    = "assist"     // IPC scope granted to the assist helper
	ScopePam       = "pam"        // IPC scope granted to the SYSTEM helper for PAM dialogs
	ScopeConsentUI = "consent_ui" // narrow IPC scope: lets the assist helper receive remote-session consent prompt + active-session banner messages (UI only; NOT desktop/clipboard/notify)

	// ScopeConsentUIFallback lets a user-role helper that advertised native
	// consent-dialog support (AuthRequest.SupportsConsentUI) receive the
	// remote-session consent prompt + banner messages when no assist helper
	// (ScopeConsentUI) is connected. Granted only on explicit advertisement so
	// older helpers keep helper_absent semantics instead of timing out.
	ScopeConsentUIFallback = "consent_ui_fallback"

	// ScopeMessaging lets an Assist helper receive endpoint message cards
	// (message_show/message_retract) and report message_presented/ack/dismissed.
	// Granted per session only when the helper advertised
	// AuthRequest.SupportsMessaging, so an Assist build that predates the card
	// never receives a message it cannot render. Deliberately separate from
	// ScopeConsentUI: that scope carries Breeze-owned consent wording only and
	// must never carry operator-chosen text.
	ScopeMessaging = "messaging"
)

const (
	HelperBinaryUserHelper    = "user_helper"
	HelperBinaryDesktopHelper = "desktop_helper"
	HelperBinaryAssistHelper  = "assist_helper"
)

const (
	DesktopContextUserSession = "user_session"
	DesktopContextLoginWindow = "login_window"
)

// ConsoleUserChangedPayload is sent from agent to desktop helpers when
// the macOS console user changes (login/logout/switch).
type ConsoleUserChangedPayload struct {
	Username string `json:"username"`
}

// AuthRequest is sent by the user helper to the root daemon after connecting.
type AuthRequest struct {
	ProtocolVersion int        `json:"protocolVersion"`
	UID             uint32     `json:"uid"`
	SID             string     `json:"sid,omitempty"` // Windows Security Identifier
	Username        string     `json:"username"`
	SessionID       string     `json:"sessionId"`
	DisplayEnv      string     `json:"displayEnv"`
	PID             int        `json:"pid"`
	BinaryHash      string     `json:"binaryHash"`
	WinSessionID    uint32     `json:"winSessionId,omitempty"` // Windows session ID (1, 2, etc.)
	HelperRole      HelperRole `json:"helperRole,omitempty"`   // "system" | "user" | "watchdog" | "assist" (default: "system")
	BinaryKind      string     `json:"binaryKind,omitempty"`   // "user_helper", "desktop_helper", or "assist_helper"
	DesktopContext  string     `json:"desktopContext,omitempty"`

	// SupportsConsentUI advertises that this helper can natively render the
	// remote-session consent dialog (consent_request). The granted
	// consent_ui_fallback scope also carries the active-session banner
	// messages (banner_show/banner_hide), not only the consent dialog itself.
	// Drives the consent_ui_fallback scope grant. Additive: absent/false on
	// older helpers.
	SupportsConsentUI bool `json:"supportsConsentUi,omitempty"`

	// ConsentProtocolVersion advertises the consent prompt exchange this
	// helper speaks (see ConsentProtocolVersion). Absent/0 means version 1.
	ConsentProtocolVersion int `json:"consentProtocolVersion,omitempty"`

	// SupportsMessaging advertises that this Assist helper renders endpoint
	// message cards. Drives the messaging scope grant. Additive: absent/false
	// on older helpers, which therefore get the native fallback.
	SupportsMessaging bool `json:"supportsMessaging,omitempty"`

	// Preserve older Assist auth payloads on round trip. This retired flag
	// grants no scope and is ignored by the broker.
	LegacyChat bool `json:"supportsChat,omitempty"`

	// SupportsTargetedPamDismiss advertises that this SYSTEM helper honours
	// PamDismissConsentRequest.Instance (dismiss one specific consent.exe and
	// nothing else). Additive: older helpers omit it and are never sent a
	// targeted dismissal, because they would ignore the target (#8995).
	SupportsTargetedPamDismiss bool `json:"supportsTargetedPamDismiss,omitempty"`

	// SupportsPamDialogClose advertises that this SYSTEM helper honours
	// pam_close_dialog: it takes down its own open PAM elevation dialog for a
	// request and reports once the window is gone (#10370). Additive: older
	// helpers omit it and are never sent the verb.
	SupportsPamDialogClose bool `json:"supportsPamDialogClose,omitempty"`

	// Branding sync includes support at version 2 and the tray icon at version 3.
	PromptIdentityProtocolVersion int `json:"promptIdentityProtocolVersion,omitempty"`
	// PromptProtocolVersion advertises the prompt host contract this
	// renderer speaks (ipc.PromptProtocolVersion; absent = 0 = none). The
	// broker clamps it to its own. Additive (#10190).
	PromptProtocolVersion int `json:"promptProtocolVersion,omitempty"`

	// PromptKinds lists the prompt kinds this renderer can draw, each with
	// its own version ("restart.prompt@1"). The broker grants the prompt /
	// prompt_operator scopes only for advertised kinds of that copy class and
	// the helper's role; unknown or malformed entries are ignored.
	PromptKinds []string `json:"promptKinds,omitempty"`

	// RendererVersion is the renderer build's version, recorded on the
	// session for the technician-side observation (W02 promptHost telemetry).
	RendererVersion string `json:"rendererVersion,omitempty"`

	// UILocale is the signed-in user's UI language as the helper probed it
	// (BCP 47 or POSIX, e.g. "de-DE", "fr_CA.UTF-8"; empty = unknown). The
	// prompt host negotiates it to a catalog locale (promptcatalog.Negotiate)
	// for the strings it renders for this session. Additive (#10190 W03).
	UILocale string `json:"uiLocale,omitempty"`

	// LogindSessionID and SpawnTicket are presented only by the Linux
	// per-session desktop helper (#12117): the logind session root spawned it
	// into, and the single-use ticket root minted for that spawn. The broker
	// treats both as claims; the ticket is checked against the kernel uid and
	// root's own record. Any other helper presenting either is refused.
	LogindSessionID string `json:"logindSessionId,omitempty"`
	SpawnTicket     string `json:"spawnTicket,omitempty"`

	// PrincipalTokenProtocolVersion is the per-person credential exchange an
	// Assist build speaks (TypeHelperPrincipalToken); 0 or absent = none. The
	// agent sends a per-person credential only to a session advertising 1 or
	// more, and only the Assist role can claim it.
	PrincipalTokenProtocolVersion int `json:"principalTokenProtocolVersion,omitempty"`
}

// AuthResponse is sent by the root daemon back to the user helper.
//
// Permanent is set to true when the rejection reason is not transient
// (SID mismatch, protocol version mismatch, binary hash mismatch, etc.).
// The helper treats Permanent=true as fatal: it exits with code 2 so the
// lifecycle manager can back off, instead of immediately reconnecting.
type AuthResponse struct {
	Accepted      bool     `json:"accepted"`
	SessionKey    string   `json:"sessionKey,omitempty"`
	AgentID       string   `json:"agentId,omitempty"`
	AllowedScopes []string `json:"allowedScopes,omitempty"`
	Reason        string   `json:"reason,omitempty"`
	Permanent     bool     `json:"permanent,omitempty"`

	// Code is a machine-readable rejection class for Accepted==false. Known
	// values: "not_desired" (helper key absent from the lifecycle desired set
	// — in on-demand mode this is the NORMAL answer for a logon-task helper
	// and the helper should exit 0), "duplicate_key".
	Code string `json:"code,omitempty"`

	// AgentHandlesTCCNotice tells a macOS helper that the agent shows the
	// permission notice itself, from this helper's tcc_status reports, so the
	// helper must not show its own reminder (#10190 W04 skew rule). Additive:
	// an older agent omits it (false) and the helper keeps reminding, and an
	// older helper ignores it while the agent never sets it for a helper whose
	// live advertisement lacks notice.info@1.
	AgentHandlesTCCNotice bool `json:"agentHandlesTCCNotice,omitempty"`
}

// Capabilities is sent by the user helper after successful auth.
type Capabilities struct {
	CanNotify     bool   `json:"canNotify"`
	CanTray       bool   `json:"canTray"`
	CanCapture    bool   `json:"canCapture"`
	CanClipboard  bool   `json:"canClipboard"`
	DisplayServer string `json:"displayServer"`
	// CallerVerify is advertised by an Assist helper that can render the
	// caller-verification card (#6354 W02). Old helpers omit it (false). The
	// broker keeps it only for an assist-role session holding consent_ui.
	CallerVerify bool `json:"callerVerify"`
}

// IPCCommand is a command forwarded from root daemon to user helper.
type IPCCommand struct {
	CommandID string          `json:"commandId"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

// IPCCommandResult is the result from user helper back to root daemon.
type IPCCommandResult struct {
	CommandID string          `json:"commandId"`
	Status    string          `json:"status"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     string          `json:"error,omitempty"`
}

// NotifyRequest asks the user helper to show a desktop notification.
//
// Actions turns it into an interactive prompt: a helper that understands them
// renders a modal dialog with those buttons and answers with the clicked label
// in NotifyResult.ActionClicked. Both Actions and TimeoutMs are optional and
// omitempty, so an OLD helper still unmarshals the request and shows its plain
// toast, and a NEW helper on an old agent simply never receives any actions.
type NotifyRequest struct {
	Title   string   `json:"title"`
	Body    string   `json:"body"`
	Icon    string   `json:"icon,omitempty"`
	Urgency string   `json:"urgency,omitempty"`
	Actions []string `json:"actions,omitempty"`
	// TimeoutMs is how long the helper should hold an interactive prompt open
	// before giving up and reporting no decision. Ignored when Actions is empty.
	TimeoutMs int `json:"timeoutMs,omitempty"`
	// FallbackDialog asks the helper to show a native, self-dismissing
	// information dialog when the toast cannot be shown (#6864). Set only for
	// notices the user must see, such as "a technician connected to your
	// session"; the reboot ladder leaves it false so it never becomes a dialog.
	// Ignored when Actions is non-empty. A helper built before this field
	// existed ignores it and keeps the toast-only behaviour.
	FallbackDialog bool `json:"fallbackDialog,omitempty"`
}

// NotifyResult is the user helper's response after showing a notification.
type NotifyResult struct {
	Delivered     bool   `json:"delivered"`
	ActionClicked string `json:"actionClicked,omitempty"`
}

// PamRequestDialog asks the user helper to show a PAM elevation approval dialog.
type PamRequestDialog struct {
	ExePath        string `json:"exePath"`
	Signer         string `json:"signer"`
	Hash           string `json:"hash"`
	SubjectUser    string `json:"subjectUser"`
	CommandLine    string `json:"commandLine"`
	Reason         string `json:"reason"`
	IntentSummary  string `json:"intentSummary"`
	TimeoutSeconds int    `json:"timeoutSeconds"`
	// AutoApproved marks a request an IT rule already approved (#12647). The
	// user's click is still required; only the dialog's wording changes.
	AutoApproved bool `json:"autoApproved,omitempty"`
}

// PamDialogResult is the user helper's response after showing a PAM dialog.
type PamDialogResult struct {
	Approved        bool   `json:"approved"`
	Reason          string `json:"reason,omitempty"`
	DismissedByUser bool   `json:"dismissedByUser"`
}

// PamDismissConsentRequest asks the SYSTEM helper to dismiss consent.exe.
// DeadlineUnixMs bounds input injection inside the target session and leaves
// the broker time to receive the helper's correlated response.
type PamDismissConsentRequest struct {
	DeadlineUnixMs int64 `json:"deadlineUnixMs"`
	// Instance, when set, restricts the dismissal to that one consent.exe
	// process: the helper must leave every other UAC prompt alone and report
	// no_consent_window if the instance is gone. Absent on an untargeted
	// dismissal (a deny whose consent.exe is unknown, and PAM gate recovery
	// probes). Only sent to helpers that advertised
	// AuthRequest.SupportsTargetedPamDismiss — an older helper would ignore the
	// field and dismiss whatever prompt it found (#8995).
	Instance *PamConsentInstance `json:"instance,omitempty"`
}

// PamCloseDialog asks the SYSTEM helper to take down its own PAM elevation
// dialog for DialogID (the envelope ID the pam_request_dialog was sent with)
// before the agent dismisses consent.exe on the deny path (#10370). The
// dialog is topmost and takes the foreground, so while it is open an Escape
// meant for the UAC prompt can land on it instead.
type PamCloseDialog struct {
	DialogID string `json:"dialogId"`
}

// PamCloseDialogResult reports whether the dialog is gone. WasOpen is false
// when no dialog for DialogID was open (already answered or timed out on its
// own); Closed is then true. Closed=false means the window could still be on
// screen when the helper replied.
type PamCloseDialogResult struct {
	Closed  bool   `json:"closed"`
	WasOpen bool   `json:"wasOpen"`
	Reason  string `json:"reason,omitempty"`
}

// PamConsentInstance identifies one consent.exe process by PID plus its
// creation time (Unix nanoseconds, from GetProcessTimes), so a reused PID can
// never be mistaken for the original prompt.
type PamConsentInstance struct {
	PID             uint32 `json:"pid"`
	CreatedUnixNano int64  `json:"createdUnixNano"`
}

// Valid reports whether both halves of the identity are present.
func (i PamConsentInstance) Valid() bool { return i.PID != 0 && i.CreatedUnixNano > 0 }

// PamDismissConsentResult reports whether the helper dismissed consent.exe.
type PamDismissConsentResult struct {
	Success       bool   `json:"success"`
	Reason        string `json:"reason"`
	DetailMessage string `json:"detailMessage,omitempty"`
}

// TrayUpdate tells the user helper to update the system tray icon/menu.
type TrayUpdate struct {
	Status    string     `json:"status"`
	Tooltip   string     `json:"tooltip"`
	MenuItems []MenuItem `json:"menuItems,omitempty"`
}

// MenuItem is an entry in the system tray menu.
type MenuItem struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Enabled bool   `json:"enabled"`
}

// TrayAction is sent by the user helper when a tray menu item is clicked.
type TrayAction struct {
	MenuItemID string `json:"menuItemId"`
}

// DesktopStartRequest is sent from the service to the user helper to start a
// remote desktop session. The helper creates the full WebRTC pipeline and
// returns an SDP answer.
type DesktopStartRequest struct {
	SessionID string `json:"sessionId"`
	// StartGeneration is the server's monotonic desktop_start_generation for
	// this start, as a canonical decimal string. It is a bigint on
	// the server and an int64 here, so it never travels as a JSON number —
	// above 2^53 that silently rounds. Empty from an older service, which the
	// helper admits exactly as the agent does (mixed-fleet rollout).
	StartGeneration string          `json:"startGeneration,omitempty"`
	Offer           string          `json:"offer"`
	ICEServers      json.RawMessage `json:"iceServers,omitempty"`
	// RelayOnly is set by the server while the device is network-isolated
	// (OD9): the helper must use ICETransportPolicyRelay with TURN servers
	// only. Additive and omitempty — an older helper ignores it, an older
	// service never sends it (false), so non-isolated sessions are unchanged.
	RelayOnly    bool   `json:"relayOnly,omitempty"`
	DisplayIndex int    `json:"displayIndex"`
	GPUVendor    string `json:"gpuVendor,omitempty"`
	// Agent-enforced session policy (findings #2, #7). Clipboard direction gates
	// are pointers so an older service that doesn't set them leaves the helper at
	// permissive defaults (preserve existing behavior). Timeouts of 0 = disabled.
	ClipboardHostToViewer *bool `json:"clipboardHostToViewer,omitempty"`
	ClipboardViewerToHost *bool `json:"clipboardViewerToHost,omitempty"`
	// AudioHostToViewer allows the viewer to hear this computer. Unlike the
	// clipboard fields, nil means NOT allowed.
	AudioHostToViewer       *bool `json:"audioHostToViewer,omitempty"`
	IdleTimeoutMinutes      int   `json:"idleTimeoutMinutes,omitempty"`
	MaxSessionDurationHours int   `json:"maxSessionDurationHours,omitempty"`
	// RevocationLease is the server-issued lease this session must keep alive.
	// The agent process (the only one holding the command WebSocket) performs
	// the renewals and forwards a revocation to the helper as TypeDesktopStop;
	// the helper still needs the lease so its own watchdog enforces the hard
	// deadline and the expiry+grace cutoff locally. Nil is refused by
	// validateDesktopStartRequest — a session with no lease is unrevokable.
	RevocationLease *RevocationLease `json:"revocationLease,omitempty"`
	// Prompt carries the consent/notification configuration for the session.
	// Nil means no prompt or banner is requested (legacy behaviour).
	Prompt *DesktopPrompt `json:"prompt,omitempty"`
}

// RevocationLease is the wire form of a desktop session's revocation lease.
// Times are epoch milliseconds and intervals are whole seconds so the JSON is
// identical to what the API ships in the start_desktop payload.
type RevocationLease struct {
	Token              string `json:"token"`
	ExpiresAtUnixMs    int64  `json:"expiresAtUnixMs"`
	HardDeadlineUnixMs int64  `json:"hardDeadlineUnixMs"`
	RenewEverySec      int64  `json:"renewEverySec"`
	GraceSec           int64  `json:"graceSec"`
	// ExpiresInMs and HardDeadlineInMs carry the same two deadlines as the
	// time remaining when the server sent them (#11840). They need no clock
	// agreement, and when set they win over the absolute fields. Only the
	// server-payload decoder fills them: the agent hands its helper deadlines
	// already resolved to this machine's clock, in the absolute fields, so an
	// older helper reads them correctly too.
	ExpiresInMs      int64 `json:"expiresInMs,omitempty"`
	HardDeadlineInMs int64 `json:"hardDeadlineInMs,omitempty"`
}

// DesktopStartResponse is returned by the user helper after creating the
// WebRTC peer connection.
type DesktopStartResponse struct {
	SessionID string `json:"sessionId"`
	Answer    string `json:"answer"`
}

// DesktopLeaseRenewRequest is sent by a helper that hosts a desktop session,
// asking the agent to renew that session's revocation lease with the control
// plane. Unsolicited (no reply on this envelope) — the answer comes back
// separately as a DesktopLeaseUpdate, because the round trip to the API is far
// longer than the IPC command timeout and must not hold an IPC slot open.
type DesktopLeaseRenewRequest struct {
	SessionID string `json:"sessionId"`
}

// DesktopLeaseUpdate is the agent forwarding the control plane's answer to a
// helper-hosted session's lease renewal.
//
// Revoked=true means the control plane ended the session; the helper stops it
// through its normal stop path. Otherwise the deadlines extend the helper's
// local watchdog, which stays authoritative: it stops the session at
// expiresAt+grace or the hard deadline whether or not the agent ever answers.
type DesktopLeaseUpdate struct {
	SessionID          string `json:"sessionId"`
	ExpiresAtUnixMs    int64  `json:"expiresAtUnixMs,omitempty"`
	HardDeadlineUnixMs int64  `json:"hardDeadlineUnixMs,omitempty"`
	Revoked            bool   `json:"revoked,omitempty"`
	Reason             string `json:"reason,omitempty"`
	// Unavailable is the control plane's "I cannot answer right now". It is
	// NOT a renewal: before a session's first successful renewal it ends the
	// session, afterwards the grace window governs.
	// Absent on an older service, where the answer was swallowed entirely.
	Unavailable bool `json:"unavailable,omitempty"`
}

// DesktopStopRequest tells the user helper to tear down a desktop session.
type DesktopStopRequest struct {
	SessionID string `json:"sessionId"`
	// TerminalGeneration is the generation at which the session was declared
	// terminal, as a canonical decimal string. Empty from an older
	// service; the helper's tombstone is installed either way, since a stop is
	// an unambiguous terminal decision whatever its generation says.
	TerminalGeneration string `json:"terminalGeneration,omitempty"`
}

// DesktopFenceSync seeds a freshly connected helper with the service's
// start fence, so a helper that restarts mid-session cannot be talked
// into replaying a start the service has already superseded or tombstoned.
//
// Sent agent -> helper on connect, before any start may be admitted for a
// session carrying a generation.
type DesktopFenceSync struct {
	Sessions map[string]DesktopFenceEntry `json:"sessions"`
}

// DesktopFenceEntry is one session's fence state on the wire. Generations are
// canonical decimal strings for the same reason as everywhere else.
type DesktopFenceEntry struct {
	// HighWater is the highest start generation the service has admitted.
	HighWater string `json:"highWater,omitempty"`
	// Terminal is the absolute tombstone.
	Terminal bool `json:"terminal,omitempty"`
}

// SASRequest is sent by the user helper to the service when it needs to
// trigger the Secure Attention Sequence (Ctrl+Alt+Del). The service is the
// SCM-registered process with the highest chance of SendSAS(FALSE) succeeding.
// The helper may also attempt it as a fallback.
type SASRequest struct {
	WinSessionID uint32 `json:"winSessionId,omitempty"`
}

// SASResponse is sent by the service back to the helper after invoking SAS.
type SASResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// DesktopPeerDisconnectedNotice is sent by the user helper to the service
// when a WebRTC peer connection drops (Failed or Closed). The service relays
// this to the API so it can mark the session as disconnected.
//
// Reason (#5300) is the session's LastStopReason() at the time it stopped —
// e.g. the Win32 error the no-video watchdog's capturer swallowed — so a
// mid-session capture failure reaches the technician the same way the
// startup probe path already does. Empty for every other stop path (peer
// disconnect grace timeout, lifetime policy, operator stop). Older helpers
// omit this field entirely; the service treats a missing Reason the same as
// an empty one.
type DesktopPeerDisconnectedNotice struct {
	SessionID string `json:"sessionId"`
	Reason    string `json:"reason,omitempty"`
}

// ClipboardSummary is a desktop session's clipboard traffic: direction × type
// → transfers and bytes, plus attempts the policy blocked. Never content.
type ClipboardSummary struct {
	Transfers []ClipboardTransferCount `json:"transfers"`
	Blocked   int                      `json:"blocked"`
	// SegmentID names the agent Session that counted this. One server session
	// can span several (reconnect, Retry, session switch), each reporting
	// once; the API keeps one row per segment.
	SegmentID string `json:"segmentId,omitempty"`
}

type ClipboardTransferCount struct {
	Direction string `json:"direction"` // host_to_viewer | viewer_to_host
	Type      string `json:"type"`      // text | rtf | image
	Count     int    `json:"count"`
	Bytes     int    `json:"bytes"`
}

// DesktopClipboardSummaryNotice carries a session's ClipboardSummary from the
// user helper to the service, which forwards it to the API.
type DesktopClipboardSummaryNotice struct {
	SessionID string           `json:"sessionId"`
	Clipboard ClipboardSummary `json:"clipboard"`
}

// SessionAudio is one change of "the viewer can hear this computer". SegmentID
// names the agent Session, as in ClipboardSummary. Ended is the last report of
// a segment; Enabled is then false.
type SessionAudio struct {
	SegmentID string `json:"segmentId"`
	Enabled   bool   `json:"enabled"`
	Ended     bool   `json:"ended,omitempty"`
}

// DesktopSessionAudioNotice carries a SessionAudio from the user helper to the
// service, which updates the on-screen notice and reports it to the API.
type DesktopSessionAudioNotice struct {
	SessionID string       `json:"sessionId"`
	Audio     SessionAudio `json:"audio"`
}

// DesktopClipboardReadRequest asks the service to read the clipboard through
// the user-role helper in the requesting helper's Windows session. SessionID is
// the desktop session the read is for; the service answers only the helper that
// owns it.
type DesktopClipboardReadRequest struct {
	SessionID string `json:"sessionId"`
}

// DesktopClipboardReadResult is the service's answer. Exactly one outcome is
// set: content (Type and its fields), NoSupportedFormat (the user helper saw
// nothing it can read either), Unavailable (no user helper in that Windows
// session), or Error (the read failed; the clipboard is unknown).
type DesktopClipboardReadResult struct {
	Type              string `json:"type,omitempty"`
	Text              string `json:"text,omitempty"`
	RTF               []byte `json:"rtf,omitempty"`
	Image             []byte `json:"image,omitempty"`
	ImageFormat       string `json:"imageFormat,omitempty"`
	NoSupportedFormat bool   `json:"noSupportedFormat,omitempty"`
	Unavailable       bool   `json:"unavailable,omitempty"`
	Error             string `json:"error,omitempty"`
}

// LaunchProcessRequest asks the user-role helper to launch a binary.
// The helper is already running as the logged-in user, so no token
// manipulation is needed.
//
// Security: handlers MUST validate BinaryPath against an allowlist of
// permitted executables before launching. Args should be bounded to a
// reasonable length to prevent resource exhaustion. Validation is the
// responsibility of the handler, not this message type.
type LaunchProcessRequest struct {
	BinaryPath string   `json:"binaryPath"`
	Args       []string `json:"args,omitempty"`
}

// LaunchProcessResult is the response from the user helper.
type LaunchProcessResult struct {
	OK    bool   `json:"ok"`
	PID   int    `json:"pid,omitempty"`
	Error string `json:"error,omitempty"`
}

// TCCStatus reports macOS TCC (Transparency, Consent, Control) permission
// state from the user helper to the root daemon.
type TCCStatus struct {
	ScreenRecording bool `json:"screenRecording"`
	// ScreenRecordingState is what the non-capturing check could establish
	// (#8390): "granted", "denied" or "unknown". Unknown (macOS 26+ only,
	// where preflight can misreport) keeps ScreenRecording true so a session
	// can be attempted; its own capture is the precise check.
	ScreenRecordingState string    `json:"screenRecordingState,omitempty"`
	Accessibility        bool      `json:"accessibility"`
	FullDiskAccess       bool      `json:"fullDiskAccess"`
	RemoteDesktop        *bool     `json:"remoteDesktop,omitempty"`
	CheckedAt            time.Time `json:"checkedAt"`
	// DenialVerdict names why Screen Recording or Accessibility is denied
	// (#10300): "requirement_mismatch" (the TCC row's stored code
	// requirement does not match this binary), "legacy_row_no_csreq" (a
	// requirement-less row from the retired self-heal), "not_granted",
	// "unexplained" (the row matches; the cause is elsewhere) or
	// "unobservable" (the row could not be read). Empty when nothing is
	// denied, and from helpers older than #10300: readers must treat an
	// absent value as "not diagnosed", never as healthy.
	DenialVerdict string `json:"denialVerdict,omitempty"`
}

// SessionInfoItem describes one interactive Windows session for the
// list_sessions command response.
type SessionInfoItem struct {
	SessionID       uint32 `json:"sessionId"`
	Username        string `json:"username"`
	State           string `json:"state"`
	Type            string `json:"type"`
	HelperConnected bool   `json:"helperConnected"`
	// IdleMinutes is minutes since last user input in the session, capped at
	// one week. Nil when the platform could not measure input idle.
	IdleMinutes *int `json:"idleMinutes,omitempty"`
	// SignInScreen marks the physical console session while nobody is signed
	// in to it (the Windows sign-in screen); Username is then "". It is the
	// only user-less session listed: pre-allocated RDP sessions with no user
	// are dropped. A desktop connect to it captures the sign-in screen. With
	// no user to run as it is no use as a script target; the web script
	// pickers leave it out (nothing on the agent or API enforces that).
	// Omitted when false, so every other item keeps its old shape. An older
	// server passes the item itself through without the flag, as a session
	// with an empty username (#13072).
	SignInScreen bool `json:"signInScreen,omitempty"`
}

// WatchdogPing is sent by the watchdog to the agent to request a liveness check.
type WatchdogPing struct {
	RequestHealthSummary bool `json:"requestHealthSummary"`
}

// WatchdogPong is the agent's response to a WatchdogPing.
type WatchdogPong struct {
	Healthy       bool           `json:"healthy"`
	HealthSummary map[string]any `json:"healthSummary,omitempty"`
	Uptime        int64          `json:"uptimeSeconds"`
}

// ShutdownIntent is sent by the agent to the watchdog before a graceful shutdown.
type ShutdownIntent struct {
	Reason           string `json:"reason"`
	ExpectedDuration int    `json:"expectedDurationSeconds,omitempty"`
}

// TokenUpdate is sent by the agent to the watchdog when the watchdog-scoped token changes.
type TokenUpdate struct {
	Token string `json:"token"`
}

// HelperTokenUpdate carries the helper-scoped API token to the Assist helper.
// Distinct from TokenUpdate (agent token -> watchdog) so the two tokens can
// never be cross-delivered.
type HelperTokenUpdate struct {
	Token     string `json:"token"`
	ExpiresAt string `json:"expiresAt,omitempty"` // RFC3339, optional
}

// TypeHelperPrincipalToken carries the signed-in person's own Assist
// credential (HelperPrincipalToken), sent only to that person's Assist
// session and only when it advertised PrincipalTokenProtocolVersion >= 1.
const TypeHelperPrincipalToken = "helper_principal_token"

// HelperPrincipalToken is the per-person Assist credential for the account
// signed in to the receiving session. An empty Token means the session has no
// credential now. ExpiresAt is RFC3339. DisplayName is the agent-resolved
// account name.
type HelperPrincipalToken struct {
	Token       string `json:"token"`
	ExpiresAt   string `json:"expiresAt"`
	DisplayName string `json:"displayName"`
}

// TypeAssistRequestsChanged signals a request revision to its owner's Assist session.
const TypeAssistRequestsChanged = "assist_requests_changed"

type AssistRequestsChanged struct {
	Revision string `json:"revision"`
}

// WatchdogCommand is a command forwarded from the watchdog to the agent.
type WatchdogCommand struct {
	CommandID string         `json:"commandId"`
	Type      string         `json:"type"`
	Payload   map[string]any `json:"payload,omitempty"`
}

// WatchdogCommandResult is the agent's response to a WatchdogCommand.
type WatchdogCommandResult struct {
	CommandID string `json:"commandId"`
	Status    string `json:"status"`
	Result    any    `json:"result,omitempty"`
	Error     string `json:"error,omitempty"`
}

// StateSync is sent by the agent to the watchdog to synchronize key state.
type StateSync struct {
	AgentVersion  string `json:"agentVersion"`
	ConfigHash    string `json:"configHash"`
	Connected     bool   `json:"connected"`
	LastHeartbeat string `json:"lastHeartbeat"`
	// ActiveBackupRuns is the number of backup_run commands the backup
	// helper is currently executing (sessionbroker.Broker.ActiveBackupRunCount).
	// The watchdog's CheckIPC (internal/watchdog/checks.go) uses this to veto
	// an IPC-failure escalation while a backup is in flight and this sync is
	// recent (D3): killing the backup helper mid-run on a transient IPC
	// hiccup previously had no guard at all.
	ActiveBackupRuns int `json:"activeBackupRuns,omitempty"`
	// AuthRejectedAt (RFC3339) is set instead of LastHeartbeat when the
	// agent's heartbeat loop is alive but the server is rejecting its
	// credentials (401/403, or an auth-dead backoff tick). The watchdog
	// treats a fresh value as "running, locked out" and does not restart the
	// agent for its stale heartbeat (#2796). Watchdogs that predate the field
	// ignore it, and LastHeartbeat stays empty so they cannot mistake it for
	// a successful heartbeat.
	AuthRejectedAt string `json:"authRejectedAt,omitempty"`
	// ServerUnavailableAt (RFC3339) is set instead of LastHeartbeat when the
	// agent's heartbeat loop is alive but the server answered with an
	// overload status (429/502/503/504). The watchdog treats a fresh value as
	// "running, server overloaded" and does not restart the agent for its
	// stale heartbeat (#8934). Same compatibility contract as AuthRejectedAt:
	// older watchdogs ignore it and LastHeartbeat stays empty.
	ServerUnavailableAt string `json:"serverUnavailableAt,omitempty"`
	// ControlPlaneBlockedAt (RFC3339) is set instead of LastHeartbeat when the
	// agent's heartbeat loop is alive but a network filter is blocking its
	// control plane (#8868). The watchdog treats a fresh value as "running,
	// blocked by the network" and does not restart the agent for its stale
	// heartbeat. Same compatibility contract as ServerUnavailableAt: older
	// watchdogs ignore it and LastHeartbeat stays empty.
	ControlPlaneBlockedAt string `json:"controlPlaneBlockedAt,omitempty"`
}

// IntegrityCheck asks the agent to verify the integrity of the given targets.
// Tamper protection v2 — defined, not yet implemented.
type IntegrityCheck struct {
	Targets []string `json:"targets"`
}

// IntegrityResult is the agent's response to an IntegrityCheck.
// Tamper protection v2 — defined, not yet implemented.
type IntegrityResult struct {
	Results map[string]string `json:"results"`
}

// DesktopPrompt carries consent and notification configuration embedded in a
// DesktopStartRequest. Pointer fields are optional so older services that omit
// them leave the helper at safe defaults.
type DesktopPrompt struct {
	// Mode controls how the helper handles end-user consent: "off",
	// "notify", or "consent".
	Mode string `json:"mode"`
	// TechnicianName is the display name of the connecting technician, shown
	// in consent dialogs and the session banner.
	TechnicianName *string `json:"technicianName,omitempty"`
	// TechnicianEmail is the technician's email address, shown in dialogs.
	TechnicianEmail *string `json:"technicianEmail,omitempty"`
	// OrgName is the partner/MSP organisation name shown in dialogs.
	OrgName *string `json:"orgName,omitempty"`
	// ConsentUnavailableBehavior governs what happens when the helper cannot
	// display a consent dialog (e.g. no interactive user): "proceed" or "block".
	ConsentUnavailableBehavior string `json:"consentUnavailableBehavior"`
	// ConsentTimeoutMs is how long (in ms) the helper waits for user input
	// before applying ConsentUnavailableBehavior. 0 means no timeout.
	ConsentTimeoutMs int `json:"consentTimeoutMs"`
	// NotifyOnEnd controls whether the helper shows a notification when the
	// remote session ends.
	NotifyOnEnd bool `json:"notifyOnEnd"`
	// ShowIndicator controls whether the on-screen session banner is displayed.
	ShowIndicator bool `json:"showIndicator"`
	// AllowUserEndSession lets the person at the keyboard end the session
	// from the session indicator (remote access policy
	// allow_user_end_session, #10190 W06 OD-5). Absent, as from an older
	// server, means false: no End session action is offered anywhere.
	AllowUserEndSession bool `json:"allowUserEndSession,omitempty"`
}

// ConsentRequest is sent from the service (via the helper) to the desktop
// prompt UI to ask the local user to allow or deny a remote session.
type ConsentRequest struct {
	SessionID       string `json:"sessionId"`
	TechnicianName  string `json:"technicianName"`
	TechnicianEmail string `json:"technicianEmail,omitempty"`
	OrgName         string `json:"orgName,omitempty"`
	TimeoutMs       int    `json:"timeoutMs"`
	// OnTimeout is the behaviour when the dialog times out: "proceed" or "block".
	OnTimeout string `json:"onTimeout"`

	// ProtocolVersion is ConsentProtocolVersion when the agent speaks the v2
	// exchange; absent on a v1 agent. A helper answers in v2 form only when
	// this is >= 2 AND Nonce is set.
	ProtocolVersion int `json:"protocolVersion,omitempty"`
	// Nonce uniquely identifies this prompt. Every v2 consent_presented and
	// consent_result echoes it; the agent ignores anything that does not.
	Nonce string `json:"nonce,omitempty"`
}

// ConsentPresented is the v2 presentation acknowledgement: the prompt for
// Nonce is on screen and its countdown has started.
type ConsentPresented struct {
	Nonce string `json:"nonce"`
}

// ConsentCancel tells a helper to take down the prompt for Nonce: the agent is
// no longer waiting for its answer.
type ConsentCancel struct {
	Nonce string `json:"nonce"`
}

// ConsentResult is returned from the desktop prompt UI.
//
// Version 1: Decision is "allow" or "deny".
// Version 2: Nonce echoes the request, Outcome is one of the ConsentOutcome*
// values, and Detail optionally names why the prompt was unavailable
// (lowercase snake_case, e.g. "prompt_in_progress").
type ConsentResult struct {
	Decision string `json:"decision,omitempty"`
	Nonce    string `json:"nonce,omitempty"`
	Outcome  string `json:"outcome,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

// BannerShowRequest tells the desktop helper to display the on-screen session
// indicator banner.
type BannerShowRequest struct {
	SessionID       string `json:"sessionId"`
	Label           string `json:"label"`
	StartedAtUnixMs int64  `json:"startedAtUnixMs"`
}

// MessageBranding is the sender identity resolved server-side at send time.
// The helper composes the fixed "From <CompanyName>" slot from it; the message
// body can never replace that slot.
type MessageBranding struct {
	CompanyName string `json:"companyName"`
	DisplayName string `json:"displayName"`
	Accent      string `json:"accent,omitempty"`
}

// MessageShow asks the Assist helper to draw a persistent message card.
// ExpiresAt is RFC3339; the helper closes the card (and reports
// message_dismissed reason "expired") when it passes. Replay is true when the
// agent resends a still-pending card after the helper (re)authenticated.
type MessageShow struct {
	MessageID   string          `json:"messageId"`
	BatchID     string          `json:"batchId"`
	Title       string          `json:"title"`
	Body        string          `json:"body"`
	Severity    string          `json:"severity"`
	RequiresAck bool            `json:"requiresAck"`
	ExpiresAt   string          `json:"expiresAt"`
	Branding    MessageBranding `json:"branding"`
	Replay      bool            `json:"replay,omitempty"`
}

// MessageRef names one message: the message_presented / message_ack payload
// and the message_retract request.
type MessageRef struct {
	MessageID string `json:"messageId"`
}

// MessagePresented is the helper's reply to message_show (same envelope id).
// Status is empty when the card is on screen. A helper that cannot or will
// not draw it says so instead of staying silent, so the agent neither waits
// out its timeout nor shows a message the user already closed.
type MessagePresented struct {
	MessageID string `json:"messageId"`
	Status    string `json:"status,omitempty"`
}

// MessagePresented.Status values.
const (
	// MessagePresentedAlreadyResolved: this helper already saw the user
	// acknowledge, close or outlive this message. Nothing is drawn and the
	// agent must not fall back to a native toast.
	MessagePresentedAlreadyResolved = "already_resolved"
	// MessagePresentedFailed: the card could not be drawn (invalid content,
	// window error). The agent falls back to the native path at once.
	MessagePresentedFailed = "failed"
)

// Message dismissal reasons carried by message_dismissed.
const (
	MessageDismissReasonUser    = "user"
	MessageDismissReasonExpired = "expired"
)

// MessageDismissed reports a card closed without an acknowledgement.
type MessageDismissed struct {
	MessageID string `json:"messageId"`
	Reason    string `json:"reason,omitempty"`
}

// MaxICECandidateBytes bounds one ICE candidate line on every hop (#9182).
const MaxICECandidateBytes = 1024

// ICECandidate is an RTCIceCandidateInit on the IPC wire.
type ICECandidate struct {
	Candidate        string  `json:"candidate"`
	SDPMid           *string `json:"sdpMid,omitempty"`
	SDPMLineIndex    *uint16 `json:"sdpMLineIndex,omitempty"`
	UsernameFragment *string `json:"usernameFragment,omitempty"`
}

// Validate bounds an ICE candidate from another process. An empty candidate
// line is the browser's end-of-candidates signal, never a candidate to add.
func (c ICECandidate) Validate() error {
	if c.Candidate == "" {
		return fmt.Errorf("ICE candidate is empty")
	}
	if len(c.Candidate) > MaxICECandidateBytes {
		return fmt.Errorf("ICE candidate too large")
	}
	if c.SDPMid != nil && len(*c.SDPMid) > 64 {
		return fmt.Errorf("ICE candidate sdpMid too large")
	}
	if c.UsernameFragment != nil && len(*c.UsernameFragment) > 256 {
		return fmt.Errorf("ICE candidate usernameFragment too large")
	}
	return nil
}

// DesktopICETrickleBegin tells the helper hosting SessionID to start sending
// its late local candidates, tagged with StartGeneration.
type DesktopICETrickleBegin struct {
	SessionID       string `json:"sessionId"`
	StartGeneration string `json:"startGeneration,omitempty"`
}

// DesktopLocalICECandidate is one helper trickle entry: a local candidate, or
// the end-of-gathering marker (Complete, no Candidate). Seq orders a
// session's entries.
type DesktopLocalICECandidate struct {
	SessionID       string        `json:"sessionId"`
	StartGeneration string        `json:"startGeneration,omitempty"`
	Seq             int           `json:"seq"`
	Candidate       *ICECandidate `json:"candidate,omitempty"`
	Complete        bool          `json:"complete,omitempty"`
}

// DesktopRemoteICECandidate is a viewer candidate relayed to the helper that
// hosts SessionID.
type DesktopRemoteICECandidate struct {
	SessionID       string       `json:"sessionId"`
	StartGeneration string       `json:"startGeneration,omitempty"`
	Candidate       ICECandidate `json:"candidate"`
}
