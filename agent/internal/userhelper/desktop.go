package userhelper

import (
	"encoding/json"
	"fmt"
	"image"
	"regexp"
	"runtime"

	"github.com/pion/webrtc/v4"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

const (
	maxDesktopDisplayIndex = 16
	maxDesktopOfferBytes   = 256 * 1024
	maxDesktopICEBytes     = 64 * 1024

	// Sane upper bounds for caller-supplied lifetime limits. Values above the
	// cap are almost certainly a bug or hostile input.
	maxIdleTimeoutMinutes   = 1440 // 24h
	maxSessionDurationHours = 12   // hard cap; 0 and >12 both resolve to it (desktop.MaxSessionDurationCap)
)

var helperDesktopSessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// helperDesktopManager manages remote desktop sessions within the user helper.
// It wraps desktop.SessionManager and handles IPC-driven lifecycle.
type helperDesktopManager struct {
	mgr *desktop.SessionManager
}

// Swappable in tests: the platform the preload decision is made for, and the
// two constructors it chooses between.
var (
	openH264PreloadGOOS             = runtime.GOOS
	newSessionManager               = desktop.NewSessionManager
	newSessionManagerWithoutPreload = desktop.NewSessionManagerWithoutPreload
)

// helperPreloadsOpenH264 reports whether a helper with this role should load
// OpenH264 at startup. A user-role helper on Windows never hosts a desktop
// session (see currentCapabilities) and cannot read the library's folder, so
// its preload only logged a misleading error (#10540). On macOS and Linux the
// user-role helper is the one that captures.
func helperPreloadsOpenH264(goos string, role ipc.HelperRole) bool {
	return !(goos == "windows" && role == ipc.HelperRoleUser)
}

func newHelperDesktopManager(role ipc.HelperRole, desktopContext string) *helperDesktopManager {
	newManager := newSessionManager
	if !helperPreloadsOpenH264(openH264PreloadGOOS, role) {
		newManager = newSessionManagerWithoutPreload
	}
	mgr := newManager()
	cfg := mgr.CaptureConfig()
	if desktopContext != "" {
		cfg.DesktopContext = desktopContext
	}
	mgr.SetCaptureConfig(cfg)
	return &helperDesktopManager{mgr: mgr}
}

// startSession parses the IPC request, creates the WebRTC session, and returns
// the SDP answer.
func (h *helperDesktopManager) startSession(req *ipc.DesktopStartRequest) (*ipc.DesktopStartResponse, error) {
	// Parse ICE servers from raw JSON
	var iceServers []desktop.ICEServerConfig
	if len(req.ICEServers) > 0 {
		if err := json.Unmarshal(req.ICEServers, &iceServers); err != nil {
			// Relay-only has no safe default: falling back would surface as a
			// misleading "no TURN server" error, so name the real cause.
			if req.RelayOnly {
				return nil, fmt.Errorf("relay-only desktop session: invalid iceServers payload: %w", err)
			}
			log.Warn("failed to parse ICE servers from IPC, using defaults", "error", err)
		}
	}

	if req.GPUVendor != "" {
		h.mgr.SetGPUVendor(req.GPUVendor)
	}

	// Build the agent-enforced policy via the single centralized decoder so the
	// nil→permissive clipboard logic and the <=0→unset timeout logic live in
	// exactly one place (shared base with the map-payload decoder). Bounds were
	// already enforced by validateDesktopStartRequest.
	policy := desktop.ResolveSessionPolicyFromIPC(*req)

	answer, err := h.mgr.StartSession(req.SessionID, req.Offer, iceServers, req.DisplayIndex, policy)
	if err != nil {
		return nil, fmt.Errorf("start desktop session: %w", err)
	}

	return &ipc.DesktopStartResponse{
		SessionID: req.SessionID,
		Answer:    answer,
	}, nil
}

func validateDesktopStartRequest(req *ipc.DesktopStartRequest) error {
	if req == nil {
		return fmt.Errorf("desktop start request is required")
	}
	if !helperDesktopSessionIDPattern.MatchString(req.SessionID) {
		return fmt.Errorf("invalid sessionId")
	}
	if req.Offer == "" {
		return fmt.Errorf("offer is required")
	}
	// Reject a generation we could not compare before anything else
	// looks at the request. Empty is fine (older service); malformed is not.
	if req.StartGeneration != "" {
		if _, err := parseHelperGeneration(req.StartGeneration); err != nil {
			return err
		}
	}
	if len(req.Offer) > maxDesktopOfferBytes {
		return fmt.Errorf("offer too large")
	}
	if len(req.ICEServers) > maxDesktopICEBytes {
		return fmt.Errorf("iceServers too large")
	}
	if req.DisplayIndex < 0 || req.DisplayIndex > maxDesktopDisplayIndex {
		return fmt.Errorf("displayIndex out of range")
	}
	// Clamp/reject lifetime bounds. Negative values must NOT silently decode to
	// "disabled" (fail-open) — reject them outright rather than letting the >0
	// guard in the policy decoder drop them.
	if req.IdleTimeoutMinutes < 0 {
		return fmt.Errorf("idleTimeoutMinutes must not be negative: %d", req.IdleTimeoutMinutes)
	}
	if req.IdleTimeoutMinutes > maxIdleTimeoutMinutes {
		return fmt.Errorf("idleTimeoutMinutes %d exceeds max %d", req.IdleTimeoutMinutes, maxIdleTimeoutMinutes)
	}
	if req.MaxSessionDurationHours < 0 {
		return fmt.Errorf("maxSessionDurationHours must not be negative: %d", req.MaxSessionDurationHours)
	}
	// An over-cap max duration is CLAMPED here rather than rejected. Rejecting
	// it would refuse the whole session over a stale policy value, and the
	// clamp is the same one both decoders apply (0 and >12h → 12h), so the
	// helper can never be pushed past the 12h ceiling either way.
	if req.MaxSessionDurationHours > maxSessionDurationHours {
		req.MaxSessionDurationHours = maxSessionDurationHours
	}
	// A start with no USABLE revocation lease is refused: the API is not in the
	// peer-to-peer data path, so without a lease the control plane could never
	// end this session. Validated through the same shared function the agent's
	// two decoders use, so "usable" means exactly one thing everywhere — an
	// all-zero block used to slip through here and produce a session whose
	// watchdog had nothing to enforce.
	if _, err := desktop.NormalizeRevocationLease(req.RevocationLease); err != nil {
		return err
	}
	return nil
}

func validateDesktopStopRequest(req *ipc.DesktopStopRequest) error {
	if req == nil {
		return fmt.Errorf("desktop stop request is required")
	}
	if !helperDesktopSessionIDPattern.MatchString(req.SessionID) {
		return fmt.Errorf("invalid sessionId")
	}
	return nil
}

// stopSession tears down the desktop session.
func (h *helperDesktopManager) stopSession(sessionID string) {
	h.mgr.StopSession(sessionID)
}

// captureScreenshot captures a single frame from the active WebRTC session's
// capturer. Returns desktop.ErrNoActiveSession if no session is streaming.
func (h *helperDesktopManager) captureScreenshot(displayIndex int) (*image.RGBA, int, int, error) {
	return h.mgr.CaptureScreenshot(displayIndex)
}

// stopAll tears down all active sessions (for shutdown).
func (h *helperDesktopManager) stopAll() {
	h.mgr.StopAllSessions()
}

func (h *helperDesktopManager) hasActiveSessions() bool {
	return h.mgr.HasActiveSessions()
}

func (h *helperDesktopManager) setAtLoginWindow(atLoginWindow bool) {
	h.mgr.SetAtLoginWindow(atLoginWindow)
}

// Trickle ICE (#9182). The helper hosts the peer connection on service
// installs, so its late local candidates travel helper -> service -> API and
// viewer candidates come back the other way.

// localICECandidateNotice converts one trickle entry to its IPC form.
func localICECandidateNotice(sessionID, startGeneration string, c desktop.LocalICECandidate) ipc.DesktopLocalICECandidate {
	notice := ipc.DesktopLocalICECandidate{
		SessionID:       sessionID,
		StartGeneration: startGeneration,
		Seq:             c.Seq,
		Complete:        c.Complete,
	}
	if !c.Complete && c.Candidate != nil {
		notice.Candidate = &ipc.ICECandidate{
			Candidate:        c.Candidate.Candidate,
			SDPMid:           c.Candidate.SDPMid,
			SDPMLineIndex:    c.Candidate.SDPMLineIndex,
			UsernameFragment: c.Candidate.UsernameFragment,
		}
	}
	return notice
}

// beginICETrickle starts sending the session's queued and future late
// candidates. The service sends it once it has recorded this helper as the
// session's owner.
func (h *helperDesktopManager) beginICETrickle(req ipc.DesktopICETrickleBegin) error {
	if !helperDesktopSessionIDPattern.MatchString(req.SessionID) {
		return fmt.Errorf("invalid sessionId")
	}
	if !h.mgr.BeginICETrickle(req.SessionID, req.StartGeneration) {
		return fmt.Errorf("no desktop session ready to trickle")
	}
	return nil
}

// addRemoteICECandidate applies a viewer candidate the service relayed.
func (h *helperDesktopManager) addRemoteICECandidate(req ipc.DesktopRemoteICECandidate) error {
	if !helperDesktopSessionIDPattern.MatchString(req.SessionID) {
		return fmt.Errorf("invalid sessionId")
	}
	if err := req.Candidate.Validate(); err != nil {
		return err
	}
	return h.mgr.AddRemoteICECandidate(req.SessionID, req.StartGeneration, webrtc.ICECandidateInit{
		Candidate:        req.Candidate.Candidate,
		SDPMid:           req.Candidate.SDPMid,
		SDPMLineIndex:    req.Candidate.SDPMLineIndex,
		UsernameFragment: req.Candidate.UsernameFragment,
	})
}
