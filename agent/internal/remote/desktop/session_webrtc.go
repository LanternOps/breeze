package desktop

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"

	"github.com/breeze-rmm/agent/internal/remote/clipboard"
	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// SessionPolicy is the server-resolved, agent-enforced policy for a desktop
// session. The API server is not in the peer-to-peer data path, so the agent is
// the enforcement point (the viewer is untrusted). Findings #2 and #7.
//
// A zero-value SessionPolicy{} is fail-CLOSED for clipboard (both directions
// disabled) and fail-OPEN for lifetime (both timers disabled). Construct via
// DefaultSessionPolicy() (see session_policy.go) so clipboard defaults are
// permissive and the IPC/map decoders can't drift on what "default" means.
type SessionPolicy struct {
	// RelayOnly is server-decided while the device is isolated (OD9).
	RelayOnly             bool
	ClipboardHostToViewer bool
	ClipboardViewerToHost bool
	// AudioHostToViewer allows the viewer to hear this computer. False unless
	// the server says true: a missing value never allows sound, unlike the
	// clipboard fields.
	AudioHostToViewer bool
	IdleTimeout       time.Duration // 0 = disabled
	// MaxDuration is clamped to MaxSessionDurationCap (12h) by both decoders
	// and again by shouldStopForLifetime. 0 means the cap, NOT "unlimited".
	MaxDuration time.Duration
	// RevocationLease is the server-issued lease this session must keep alive
	// to keep streaming. Required: a start without one is refused with
	// ErrRevocationLeaseRequired, because the API is not in the peer-to-peer
	// data path and the lease is its only way to end a live session.
	RevocationLease *RevocationLease
}

// newDesktopAPI returns the pion API for the agent's side of a session. se has
// the ICE timeout tuning (keep NAT bindings alive, detect failures faster) and
// pion's logs routed into the agent log (#9182).
func newDesktopAPI(se webrtc.SettingEngine) (*webrtc.API, error) {
	// Register playout-delay RTP header extension for low-latency screen sharing.
	// This signals to Chrome that frames should be rendered immediately rather than
	// buffered in a jitter buffer designed for video calls.
	mediaEngine := &webrtc.MediaEngine{}
	if err := mediaEngine.RegisterDefaultCodecs(); err != nil {
		return nil, fmt.Errorf("failed to register default codecs: %w", err)
	}
	const playoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"
	if regErr := mediaEngine.RegisterHeaderExtension(
		webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI},
		webrtc.RTPCodecTypeVideo,
	); regErr != nil {
		slog.Warn("Failed to register playout-delay extension (non-fatal)", "error", regErr.Error())
	}

	return webrtc.NewAPI(
		webrtc.WithMediaEngine(mediaEngine),
		webrtc.WithSettingEngine(se),
	), nil
}

// createAnswer applies the viewer's offer and returns the answer to it.
func createAnswer(pc *webrtc.PeerConnection, offer string) (webrtc.SessionDescription, error) {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("failed to set remote description: %w", err)
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("failed to create answer: %w", err)
	}
	return answer, nil
}

// StartSession creates and starts a new remote desktop session.
// iceServers is optional outside relay-only mode; if nil, falls back to Google STUN.
func (m *SessionManager) StartSession(sessionID string, offer string, iceServers []ICEServerConfig, displayIndex int, policy SessionPolicy) (answer string, err error) {
	// Serialize concurrent StartSession calls. Without this, two retries
	// with the same sessionID (e.g. heartbeat-poll + WS fast path delivering
	// the same dedup-bypassed start_desktop command) would both drain the
	// map, both build peerConns/capturers/encoders under their own cloned
	// state, and the second m.sessions[sessionID] = ... write would orphan
	// the first Session with a live frameLoop goroutine. #434 dedup bypass
	// made this race reachable.
	m.startMu.Lock()
	defer m.startMu.Unlock()

	// Validate the ICE configuration before tearing anything down: a relay-only
	// start with no TURN server must fail without ending the current session.
	config, err := buildICEConfiguration(iceServers, policy.RelayOnly)
	if err != nil {
		return "", err
	}

	sessionStart := time.Now()
	// Desktop Duplication and GPU pipelines get unstable with multiple concurrent
	// sessions in one process. Enforce single active desktop session per agent.
	var toStop []*Session
	m.mu.Lock()
	for id, s := range m.sessions {
		delete(m.sessions, id)
		if s != nil {
			toStop = append(toStop, s)
		}
	}
	m.mu.Unlock()
	for _, s := range toStop {
		s.Stop()
	}
	if elapsed := time.Since(sessionStart); elapsed > 500*time.Millisecond {
		slog.Info("StartSession: stop existing sessions took long", "session", sessionID, "elapsed", elapsed)
	}

	// Create WebRTC configuration (validated above, before any teardown)
	for _, s := range config.ICEServers {
		hasCreds := s.Username != ""
		slog.Info("ICE server configured", "session", sessionID, "urls", s.URLs, "hasCreds", hasCreds)
	}

	api, err := newDesktopAPI(sessionSettings())
	if err != nil {
		return "", err
	}

	// Create peer connection with custom API (playout-delay + ICE tuning)
	peerConn, err := api.NewPeerConnection(config)
	if err != nil {
		return "", fmt.Errorf("failed to create peer connection: %w", err)
	}

	// Capture config for this session (optionally targeting a display).
	capConfig := m.CaptureConfig()
	if displayIndex > 0 {
		capConfig.DisplayIndex = displayIndex
	}

	// A process with a registered session backend (the Linux desktop
	// helper, #12117) takes capture and input from one backend session;
	// otherwise both are today's platform code. Opened before the Session
	// exists because its input sink is fixed at construction; once the
	// Session is published, doCleanup closes it.
	backendSession, err := openRegisteredBackendSession(capConfig)
	if err != nil {
		_ = peerConn.Close()
		return "", fmt.Errorf("failed to create screen capturer: %w", err)
	}

	// Create session early so external StopSession calls and peer callbacks can
	// clean up even if we fail before returning an answer.
	session := &Session{
		id:           sessionID,
		peerConn:     peerConn,
		backend:      backendSession,
		inputHandler: NewSafeInput(sessionInputHandler(backendSession, m.config.DesktopContext), sessionID),
		done:         make(chan struct{}),
		isActive:     true,
		fps:          defaultFrameRate,
		differ:       newFrameDiffer(),
		cursor:       newCursorOverlay(),
		metrics:      newStreamMetrics(),
		sasHandler:   m.OnSASRequest,

		onClipboardSummary: m.OnClipboardSummary,
		onSessionAudio:     m.OnSessionAudio,
		trickle:            newICETrickle(),

		// Keep the display on for the session's whole life and wake it
		// before the first capture (#10874): a locked Mac's lock screen
		// switches the display off ~30 s after the last input, and a sleeping
		// display reads as zero displays. Taken here, before the session is
		// published to m.sessions, so a concurrent stop's doCleanup always
		// sees it; doCleanup releases it, and a failed start reaches that too.
		displayWake: acquireDisplayWakeHold(displayPower, sessionID),
	}
	session.cursorStreamEnabled.Store(false)
	session.wireInputEpochHooks()

	m.mu.Lock()
	m.sessions[sessionID] = session
	m.mu.Unlock()

	defer func() {
		if err != nil {
			m.StopSession(sessionID)
		}
	}()

	// A start with no revocation lease is refused. The API is not in the
	// peer-to-peer media/input path, so the lease is its ONLY way to end a live
	// session once the operator's authorization changes; running without one
	// would be an unrevokable remote-control session.
	if policy.RevocationLease == nil {
		return "", ErrRevocationLeaseRequired
	}
	session.leaseState = newRevocationLeaseState(*policy.RevocationLease)

	// Session-lifetime + revocation-lease enforcement (finding #2). The API
	// server is NOT in the peer-to-peer media/input path, so these agent-side
	// timers are the authoritative backstop bounding how long an operator can
	// hold control — even when the server can't reach the agent to send
	// stop_desktop. The goroutine exits on session.done (closed by Stop) and is
	// intentionally not in session.wg, so the StopSession call below cannot
	// deadlock on wg.Wait.
	session.recordInputActivity()
	go rtcguard.Func("session lifetime watcher", func() {
		m.watchSessionLifetime(sessionID, session, policy, watchdogTickInterval)
	})()

	// Create H264 video track
	videoTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:  webrtc.MimeTypeH264,
			ClockRate: 90000,
			// Main profile Level 3.1 — matches MFT encoder's CABAC configuration.
			// VideoToolbox uses Baseline; browser decoders accept both transparently.
			SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
		},
		"video",
		"desktop",
	)
	if err != nil {
		return "", fmt.Errorf("failed to create video track: %w", err)
	}
	session.videoTrack = videoTrack

	// Add video track to peer connection
	sender, err := peerConn.AddTrack(videoTrack)
	if err != nil {
		return "", fmt.Errorf("failed to add video track: %w", err)
	}

	// Drain RTCP so we don't block on backpressure.
	go rtcguard.Func("RTCP reader", func() {
		rtcpBuf := make([]byte, 1500)
		var pli pliLimiter
		for {
			n, _, readErr := sender.Read(rtcpBuf)
			if readErr != nil {
				return
			}
			pkts, perr := rtcp.Unmarshal(rtcpBuf[:n])
			if perr != nil {
				continue
			}
			session.answerPictureLoss(pkts, &pli)
		}
	})()

	// Create screen capturer (optionally targeting a specific display)
	capturerStart := time.Now()
	capturer, err := openSessionCaptureSource(session.backend, func() (ScreenCapturer, error) {
		return openSessionCapturer(capConfig)
	})
	if err != nil {
		return "", fmt.Errorf("failed to create screen capturer: %w", err)
	}
	slog.Info("StartSession: capturer created", "session", sessionID, "elapsed", time.Since(capturerStart))
	session.capturer = capturer
	session.cursorSource = capturer
	session.displayIndex = capConfig.DisplayIndex
	session.captureConfig = capConfig
	session.gpuVendor = m.gpuVendor
	if session.backend != nil {
		// The source can end on its own (the user stops sharing); that ends
		// the session with share_stopped or capture_ended. Exits on
		// session.done, like watchSessionLifetime, so not in session.wg.
		backend := session.backend
		go rtcguard.Func("capture session watcher", func() {
			m.watchSessionBackend(sessionID, session, backend)
		})()
	}

	// Set display offset so input handler translates viewer-relative coords
	// to virtual screen coords (required for multi-monitor setups). A session
	// that starts on a secure desktop keeps the origin: no desktop switch
	// follows to correct a monitor origin (#12194).
	// Recorded before the offset and the probe, so a monitor that moves during
	// startup still counts as an origin change (#13052).
	session.captureOrigin = captureOrigin(capturer)
	session.applyInputOffset(capturer, displayIndex)

	// Get screen bounds first — needed for bitrate scaling and encoder init.
	// On macOS Retina, GetScreenBounds (NSScreen × scaleFactor) may report
	// pixel dimensions that differ from what the capturer actually produces.
	// A defensive probe capture detects this mismatch and uses the actual
	// capture dimensions for encoder init when they differ.
	w, h, err := capturer.GetScreenBounds()
	if err != nil {
		return "", fmt.Errorf("failed to get screen bounds: %w", err)
	}
	// The restore path records hardware-encoder verdicts against
	// GetScreenBounds, which can differ from the probe-adjusted size below.
	boundsW, boundsH := w, h
	probeStart := time.Now()
	// repaintProbe runs before every attempt: DXGI only produces a frame when
	// desktop content changes, so an idle-but-healthy desktop would otherwise
	// time out through the whole probe budget and abort the session (#3951).
	// releaseProbeThread is called unconditionally before the error check —
	// the probe's OS-thread pin must not outlive the probe. No-op on non-Windows.
	repaintProbe, releaseProbeThread := newProbeRepainter()
	probeImg, probeErr := probeCapture(capturer.Capture, 5, 200*time.Millisecond, repaintProbe)
	releaseProbeThread()
	if probeErr != nil {
		// The display is inaccessible (disconnected Windows session, no input
		// desktop, GDI handle churn). Abort instead of returning a WebRTC
		// answer that will stream zero frames. StartSession's own deferred
		// cleanup calls StopSession, which closes the capturer.
		//
		// describeCaptureFailure appends the last error the capturer swallowed
		// as a nil frame, which is the only place a GDI-fallback failure is
		// recorded. Without it the technician sees probeCapture's generic "no
		// frame after N attempts" and nothing else: #5284 spent an entire
		// investigation on a Winlogon console whose actual failure — a Win32
		// error inside GetDIBits, every single frame — reached the dashboard as
		// "This remote session has ended" and was legible only in the endpoint's
		// own helper log. This error string is what the API stores in
		// remote_sessions.errorMessage and the viewer shows verbatim.
		return "", fmt.Errorf("screen capture failed (display may be unavailable): %w",
			describeCaptureFailure(capturer, probeErr))
	}
	pw, ph := probeImg.Rect.Dx(), probeImg.Rect.Dy()
	if pw != w || ph != h {
		slog.Info("Capture probe: actual dimensions differ from GetScreenBounds",
			"session", sessionID,
			"screenBounds", fmt.Sprintf("%dx%d", w, h),
			"actualCapture", fmt.Sprintf("%dx%d", pw, ph))
		w, h = pw, ph
	}
	captureImagePool.Put(probeImg)
	// The size the stream starts at; a frame of another size later is a
	// resolution change (#11754).
	session.captureW, session.captureH = AlignEven(w, h)
	session.captureCap = capturer
	slog.Info("StartSession: probe capture done", "session", sessionID, "elapsed", time.Since(probeStart))

	// Start at 2.5Mbps — matches the viewer's default max-bitrate slider.
	// Adaptive ramps from here. Too low and the MFT encoder can't produce
	// good keyframes; too high and it bursts the jitter buffer.
	initBitrate := 2_500_000

	// Probe the active input desktop BEFORE creating the encoder. On
	// Windows, if we're starting on Winlogon / Screen-saver / UAC, DXGI
	// Desktop Duplication can't capture it and GPU-only encoders (AMF,
	// NVENC) can't process the GDI fallback's CPU pixels. Start directly
	// on a software encoder in that case; when the desktop transitions to
	// Default (user logs in), handleDesktopSwitch swaps us back to
	// hardware. Non-Windows platforms return "" and skip this check.
	preferHardware := true
	if deskName := getCurrentInputDesktopName(); deskName != "" && isSecureDesktop(deskName) {
		slog.Info("StartSession: starting on secure desktop, preferring software encoder",
			"session", sessionID, "desktop", deskName)
		preferHardware = false
	}

	// #10880: a session in this helper process found, within the last
	// hardwareEncoderVerdictTTL, that the hardware encoder never produces a
	// frame at this resolution (it stalled at startup and failed a warm-up).
	// Start on software rather than re-learning that with a 3s frozen startup.
	// Once the verdict expires, sessions start on hardware again and the normal
	// stall/warm-up path re-probes (renewing the verdict if it fails again). The verdict comes from the
	// CPU-input restore path, so it only applies to CPU-capture sessions — not
	// to D3D11 capturers, whose zero-copy hardware path was never tested by it.
	if preferHardware && (knownDeadHardwareForCPUCapture(capturer, w, h) || knownDeadHardwareForCPUCapture(capturer, boundsW, boundsH)) {
		slog.Info("StartSession: hardware encoder produced no frames at this resolution recently in this process, starting on software",
			"session", sessionID, "verdictTTL", hardwareEncoderVerdictTTL, "dimensions", fmt.Sprintf("%dx%d", w, h))
		preferHardware = false
	}

	// Create H264 encoder via factory (will use MFT on Windows).
	// Always configure the encoder for maxFrameRate so hardware MFT rate control
	// is correct from first frame. The capture loop throttles if needed.
	encoderStart := time.Now()
	enc, err := NewVideoEncoder(EncoderConfig{
		Codec:          CodecH264,
		Quality:        QualityAuto,
		Bitrate:        initBitrate,
		FPS:            maxFrameRate,
		PreferHardware: preferHardware,
		GPUVendor:      m.gpuVendor,
	})
	if err != nil {
		return "", fmt.Errorf("failed to create H264 encoder: %w", err)
	}
	slog.Info("StartSession: encoder created", "session", sessionID, "backend", enc.BackendName(), "elapsed", time.Since(encoderStart))
	session.encoder.Store(enc)

	// OpenH264 failed to load, so the software path returned the passthrough
	// placeholder. On Windows, fall back to the Media Foundation encoder
	// (hardware MFT, else Microsoft's software MFT) instead of refusing the
	// session; this is what happens at the sign-in screen, where the encoder
	// is created with PreferHardware=false (#11392). When that fails too, the
	// error names the OpenH264 load failure so the operator sees the cause.
	usedPlaceholderFallback := false
	if enc.BackendIsPlaceholder() {
		if err := enc.ReplacePlaceholderBackend(); err != nil {
			return "", err
		}
		usedPlaceholderFallback = true
		slog.Info("StartSession: encoder replaced placeholder", "session", sessionID, "backend", enc.BackendName())
	}

	// Pass D3D11 device to encoder for GPU zero-copy pipeline setup.
	// Must happen BEFORE SetDimensions: SetDimensions eagerly initializes the
	// encoder, and the MFT zero-copy input path requires the DXGI device
	// manager to be installed during initialization (before media-type
	// negotiation) — which only happens if the device is already known.
	if tp, ok := capturer.(TextureProvider); ok {
		enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())
		slog.Info("D3D11 device passed to encoder for GPU pipeline",
			"session", sessionID)
	}

	if err := enc.SetDimensions(w, h); err != nil {
		return "", fmt.Errorf("failed to set encoder dimensions: %w", err)
	}
	// The fallback MFT activates in SetDimensions, which only logs a failure
	// (and retries on every Encode). Refuse the session with the cause now
	// rather than stream nothing.
	if usedPlaceholderFallback {
		if err := enc.FallbackActivationError(); err != nil {
			return "", err
		}
	}

	// If the capturer produces BGRA, tell the encoder to skip BGRA→RGBA conversion
	session.encoderPF = PixelFormatRGBA
	if bgraCap, ok := capturer.(BGRAProvider); ok && bgraCap.IsBGRA() {
		enc.SetPixelFormat(PixelFormatBGRA)
		session.encoderPF = PixelFormatBGRA
		slog.Info("Capturer provides BGRA, encoder set to BGRA→NV12 direct path",
			"session", sessionID)
	}

	// Only cap capture loop FPS for true placeholder backends at high res.
	// Real backends (MFT, VideoToolbox) handle 60fps fine — the capture loop
	// will uncap once hardware is confirmed on first encode.
	if enc.BackendIsPlaceholder() && w*h > 1920*1080 {
		session.fps = 15
		slog.Info("Capped FPS for placeholder encoder at high resolution",
			"session", sessionID, "fps", 15, "resolution", fmt.Sprintf("%dx%d", w, h))
	} else {
		session.fps = maxFrameRate
	}

	// Create adaptive bitrate controller — ceiling scales with resolution and
	// honors the BREEZE_REMOTE_MAX_BITRATE_BPS override. Hardware encoders
	// (AMF, NVENC) sustain high bitrate without stalling; CapForSoftwareEncoder()
	// clamps to 4Mbps when the backend is software.
	maxAdaptiveBitrate := resolutionBitrateCeiling(w, h)
	adaptive, err := NewAdaptiveBitrate(AdaptiveConfig{
		Encoder:        enc,
		InitialBitrate: initBitrate,
		MinBitrate:     500_000,
		MaxBitrate:     maxAdaptiveBitrate,
		MinQuality:     QualityLow,
		MaxQuality:     QualityUltra,
		MaxFPS:         maxFrameRate,
		OnFPSChange: func(fps int) {
			session.mu.Lock()
			session.fps = fps
			session.mu.Unlock()
			if enc := session.encoder.Load(); enc != nil {
				enc.SetFPS(fps)
			}
		},
	})
	if err == nil {
		session.adaptive = adaptive
		// If the encoder factory fell through to software (e.g. AMF init
		// failed silently), cap the adaptive controller immediately so it
		// doesn't target 4-5Mbps on a software encoder that can't sustain it.
		if !enc.BackendIsHardware() {
			adaptive.CapForSoftwareEncoder()
		}
	}

	// Create clipboard DataChannel — gated by policy (finding #7). The viewer is
	// untrusted, so the agent enforces direction here: with host→viewer off we
	// never run the watcher (no passive exfiltration of whatever the end user
	// copies); with viewer→host off inbound writes are dropped. Skip the channel
	// entirely when both directions are disabled.
	if policy.clipboardEnabled() {
		clipboardDC, cbErr := peerConn.CreateDataChannel("clipboard", nil)
		if cbErr != nil {
			slog.Warn("Failed to create clipboard DataChannel", "session", sessionID, "error", cbErr.Error())
		} else if clipboardDC != nil {
			session.clipboardSync = clipboard.NewClipboardSync(clipboardDC, m.clipboardProviderFor(sessionID), clipboard.Policy{
				HostToViewer: policy.ClipboardHostToViewer,
				ViewerToHost: policy.ClipboardViewerToHost,
			})
			session.mu.Lock()
			session.clipboardNotifier = session.clipboardSync
			session.mu.Unlock()
			hostToViewer := policy.ClipboardHostToViewer
			clipboardDC.OnOpen(rtcguard.Func("clipboard channel open", func() {
				onClipboardChannelOpen(session.clipboardSync, hostToViewer)
			}))
		}
	} else {
		slog.Info("Clipboard sync disabled by policy", "session", sessionID)
	}

	// Do not register a filedrop channel. Desktop media and input are peer to
	// peer, so the API cannot authorize or centrally audit file writes that
	// arrive over an ad-hoc data channel. The legacy handler also has no
	// first-party viewer consumer or completed-file owner. A future transfer
	// feature must start from an explicit server-resolved capability and add
	// durable audit, quota, acknowledgement and cleanup semantics end to end.

	// Create cursor DataChannel — streams remote cursor position to viewer for
	// instant cursor rendering independent of video frame rate.
	// Unordered + unreliable: latest-wins semantics, no head-of-line blocking.
	ordered := false
	maxRetransmits := uint16(0)
	cursorDC, err := peerConn.CreateDataChannel("cursor", &webrtc.DataChannelInit{
		Ordered:        &ordered,
		MaxRetransmits: &maxRetransmits,
	})
	if err != nil {
		slog.Warn("Failed to create cursor DataChannel", "session", sessionID, "error", err.Error())
	} else {
		session.cursorDC = cursorDC
	}

	// The track for the device's sound. The viewer switches it on and off.
	// Without the policy's permission there is no track, so nothing captures
	// and toggle_audio is refused, as on a device that cannot capture.
	offer, audioTrack := negotiateAudio(peerConn, offer, policy.AudioHostToViewer && canCaptureAudio())
	session.audioTrack = audioTrack

	// pion runs every callback below on a goroutine of its own. rtcguard makes a
	// panic there end a helper process as a crash, not as a rejected helper; a
	// callback registered without it fails TestEveryPionCallbackIsGuarded.

	// Handle incoming data channels (input + control from viewer)
	peerConn.OnDataChannel(rtcguard.Func1("data channel", func(dc *webrtc.DataChannel) {
		label := dc.Label()
		switch label {
		case "input", "input-r":
			reliable := isReliableOrdered(dc.Ordered(), dc.MaxRetransmits(), dc.MaxPacketLifeTime())
			if !session.acceptViewerChannel(label, dc, reliable) {
				_ = dc.Close()
				return
			}
			if label == "input" {
				session.mu.Lock()
				session.dataChannel = dc
				session.mu.Unlock()
			}
			dc.OnMessage(rtcguard.Func1("input channel message", func(msg webrtc.DataChannelMessage) {
				session.viewerChannelMessage(label, dc, msg.Data)
			}))
			dc.OnClose(rtcguard.Func("input channel close", func() { session.onViewerChannelClosed(label, dc) }))
		case "control":
			session.mu.Lock()
			session.controlDC = dc
			session.mu.Unlock()
			session.onViewerChannelAttached("control", dc)
			dc.OnMessage(rtcguard.Func1("control channel message", func(msg webrtc.DataChannelMessage) {
				session.viewerChannelMessage("control", dc, msg.Data)
			}))
			dc.OnClose(rtcguard.Func("control channel close", func() { session.onViewerChannelClosed("control", dc) }))
			dc.OnOpen(rtcguard.Func("control channel open", func() {
				// Send the current cached desktop state to this viewer so it
				// gets an initial state even if it connected after the watcher
				// quiesced. Non-darwin platforms have no cached state and this
				// is a no-op.
				m.SendDesktopStateTo(sessionID)
			}))
		}
	}))

	// Handle connection state changes.
	// On "disconnected", wait a grace period for ICE to recover (NAT rebinding,
	// TURN fallback) before tearing down. This prevents premature session kills
	// on transient network blips.
	// Log ICE connection state transitions at warn level so they ship from
	// the helper process. Helps distinguish ICE-level failures (network /
	// STUN / TURN) from peer-connection-level failures (DTLS / cert).

	// logSelectedPair emits the currently-selected ICE candidate pair so we
	// can tell a Tailscale peer-reflexive path apart from a TURN relay
	// fallback in logs. Safe to call once ICE has reached connected; before
	// then GetSelectedCandidatePair may return nil.
	logSelectedPair := func(context string) {
		sctp := peerConn.SCTP()
		if sctp == nil {
			return
		}
		dtls := sctp.Transport()
		if dtls == nil {
			return
		}
		ice := dtls.ICETransport()
		if ice == nil {
			return
		}
		pair, perr := ice.GetSelectedCandidatePair()
		if perr != nil || pair == nil {
			slog.Info("ICE selected pair", "session", sessionID, "context", context, "pair", "none")
			return
		}
		localType, remoteType := "nil", "nil"
		localAddr, remoteAddr := "", ""
		if pair.Local != nil {
			localType = pair.Local.Typ.String()
			localAddr = fmt.Sprintf("%s:%d", pair.Local.Address, pair.Local.Port)
		}
		if pair.Remote != nil {
			remoteType = pair.Remote.Typ.String()
			remoteAddr = fmt.Sprintf("%s:%d", pair.Remote.Address, pair.Remote.Port)
		}
		slog.Info("ICE selected pair",
			"session", sessionID,
			"context", context,
			"localType", localType,
			"localAddr", localAddr,
			"remoteType", remoteType,
			"remoteAddr", remoteAddr,
		)
	}

	// State transitions are info-level routine diagnostics. Operators who
	// need them flip `desktop_debug: true` in agent.yaml to elevate the
	// shipper's minimum level. Disconnect-timeout and real failures are
	// still emitted at warn below — those always ship.
	peerConn.OnICEConnectionStateChange(rtcguard.Func1("ICE connection state", func(state webrtc.ICEConnectionState) {
		slog.Info("Desktop WebRTC ICE state", "session", sessionID, "state", state.String())
		switch state {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			logSelectedPair("ice-" + state.String())
		}
	}))

	var disconnectTimer *time.Timer
	peerConn.OnConnectionStateChange(rtcguard.Func1("connection state", func(state webrtc.PeerConnectionState) {
		// Routine state transition — info level. `desktop_debug: true` in
		// agent.yaml elevates the shipper to surface these. The real
		// session-death event (disconnect grace timeout) and Failed /
		// Closed paths below stay at warn regardless.
		slog.Info("Desktop WebRTC connection state", "session", sessionID, "state", state.String())

		// Cancel any pending disconnect timer when state changes
		if disconnectTimer != nil {
			disconnectTimer.Stop()
			disconnectTimer = nil
		}

		switch state {
		case webrtc.PeerConnectionStateConnected:
			logSelectedPair("connected")
			session.startStreaming()
			if m.OnSessionStarted != nil {
				go rtcguard.Func1("session started report", m.OnSessionStarted)(sessionID)
			}

		case webrtc.PeerConnectionStateDisconnected:
			// Release now, not after the grace: a viewer that may never come
			// back cannot send its key-ups. Off the pion callback goroutine,
			// because the release waits on the input worker.
			go rtcguard.Func("peer disconnect release", session.onPeerDisconnected)()
			// Transient: a brief network blip enters this state. We deliberately
			// do NOT fire OnSessionStopped (peer_disconnected) here — doing so
			// would mark the server session disconnected+revoked on a hiccup.
			// Instead we schedule the 20s grace timer below; only the
			// grace-expired branch (terminal) and the Failed/Closed branch
			// escalate to OnSessionStopped. So peer_disconnected is terminal-only.
			//
			// Ship at warn regardless of desktop_debug — operators
			// debugging "stream freezes for ~20s sometimes" need this
			// event in the shipped logs. logSelectedPair is still info
			// level; this line is the always-on marker.
			slog.Warn("Desktop WebRTC entered disconnected state, starting 20s grace",
				"session", sessionID)
			logSelectedPair("disconnected")
			// 20s grace — dimensioned for Tailscale flaps and short transient
			// path loss. During this window pion's ICE agent retries all
			// gathered candidate pairs (including TURN relay) and can recover
			// without any agent<->viewer signaling. A true ICE restart would
			// require the viewer to re-offer with ICERestart=true (agent is
			// the answerer) — tracked as follow-up.
			disconnectTimer = time.AfterFunc(20*time.Second, rtcguard.Func("disconnect timer", func() {
				currentState := peerConn.ConnectionState()
				if currentState != webrtc.PeerConnectionStateConnected {
					slog.Warn("Desktop WebRTC did not recover from disconnected state, stopping",
						"session", sessionID, "finalState", currentState.String())
					logSelectedPair("disconnect-timeout")
					m.StopSession(sessionID)
					if m.OnSessionStopped != nil {
						// #5300: carries the no-video watchdog's swallowed
						// capture error through, when StopWithReason already
						// closed peerConn and landed the session here.
						go rtcguard.Func2("session stopped report", m.OnSessionStopped)(sessionID, session.LastStopReason())
					}
				}
			}))

		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			// The report does not always end the server session at once: when
			// the viewer announced a reconnect just before closing its peer,
			// the API holds this peer_disconnected for a short grace instead of
			// revoking under the reconnect (#10542).
			logSelectedPair("failed-or-closed")
			m.StopSession(sessionID)
			if m.OnSessionStopped != nil {
				// #5300: same rationale as the disconnect-timeout branch above.
				go rtcguard.Func2("session stopped report", m.OnSessionStopped)(sessionID, session.LastStopReason())
			}
		}
	}))

	// Candidate accounting + trickle (#9182). Installed BEFORE
	// SetLocalDescription so no candidate's callback can be missed: anything
	// gathered before the answer snapshot rides the SDP, anything after is
	// queued for BeginICETrickle.
	gatherComplete := webrtc.GatheringCompletePromise(peerConn)
	firstCandidate := make(chan struct{}, 1)
	var candMu sync.Mutex
	candCounts := map[string]int{}
	peerConn.OnICECandidate(rtcguard.Func1("ICE candidate", func(c *webrtc.ICECandidate) {
		session.trickle.observe(c)
		if c == nil {
			// pion signals end-of-gathering with a nil candidate. Summarize
			// what we gathered so we can tell whether TURN was reachable.
			// Relay candidates are the fallback path when host/srflx/prflx
			// become unreachable mid-session (e.g. Tailscale flap); no relay
			// means the session has no backup path.
			candMu.Lock()
			total := 0
			for _, n := range candCounts {
				total += n
			}
			summary := make(map[string]int, len(candCounts))
			for k, v := range candCounts {
				summary[k] = v
			}
			candMu.Unlock()
			if summary["relay"] == 0 {
				slog.Warn("ICE gathering complete with no relay candidates — TURN unreachable or unconfigured, session has no fallback path",
					"session", sessionID, "total", total, "counts", summary)
			} else {
				slog.Info("ICE gathering complete",
					"session", sessionID, "total", total, "counts", summary)
			}
			return
		}
		candMu.Lock()
		candCounts[c.Typ.String()]++
		candMu.Unlock()
		slog.Info("ICE candidate gathered",
			"session", sessionID,
			"type", c.Typ.String(),
			"protocol", c.Protocol.String(),
			"address", c.Address,
			"port", c.Port,
			"relatedAddr", c.RelatedAddress,
		)
		select {
		case firstCandidate <- struct{}{}:
		default:
		}
	}))

	pcAnswer, err := createAnswer(peerConn, offer)
	if err != nil {
		session.doCleanup()
		return "", err
	}

	// Set local description
	if err := peerConn.SetLocalDescription(pcAnswer); err != nil {
		return "", fmt.Errorf("failed to set local description: %w", err)
	}

	// Fast ICE gathering: return as soon as we have usable candidates rather
	// than waiting for full gathering. Host candidates appear in <10ms, STUN
	// reflexive candidates in ~50-200ms. We wait for the first candidate,
	// then collect for a short window before returning. Candidates gathered
	// after that (typically TURN relay) are trickled to the viewer once the
	// caller begins the trickle (#9182), so this window only has to be long
	// enough for the LAN case.
	hardTimer := time.NewTimer(iceGatherTimeout)
	defer hardTimer.Stop()

	// Phase 1: wait for first candidate (or full completion / hard timeout)
	select {
	case <-gatherComplete:
		// All candidates gathered quickly — return immediately
	case <-firstCandidate:
		// Got first candidate — give a short window to collect more
		// (host + STUN candidates typically all arrive within 500ms)
		collectTimer := time.NewTimer(500 * time.Millisecond)
		select {
		case <-gatherComplete:
			collectTimer.Stop()
		case <-collectTimer.C:
			slog.Info("ICE early-exit: returning answer with partial candidates; the rest will trickle",
				"session", sessionID,
				"gatheringState", peerConn.ICEGatheringState().String())
		case <-session.done:
			collectTimer.Stop()
			return "", fmt.Errorf("session stopped during ICE gathering")
		}
	case <-hardTimer.C:
		return "", fmt.Errorf("ICE gathering timed out after %s (no candidates)", iceGatherTimeout)
	case <-session.done:
		return "", fmt.Errorf("session stopped during ICE gathering")
	}

	// Streaming starts on PeerConnectionStateConnected to avoid sending the first
	// keyframe while the receiver is still negotiating.

	ld := session.trickle.snapshot(peerConn.LocalDescription)
	if ld == nil {
		return "", fmt.Errorf("local description not available")
	}
	slog.Info("StartSession: complete", "session", sessionID, "totalElapsed", time.Since(sessionStart))
	return ld.SDP, nil
}

// pliInterval is the least time between two PLI/FIR that are passed on.
const pliInterval = 500 * time.Millisecond

// pliLimiter spaces the viewer's PLI/FIR. RTCP reader goroutine only.
type pliLimiter struct {
	last time.Time
	enc  *VideoEncoder
	// idleAt is when a PLI/FIR from the viewer's idle timer was last answered.
	idleAt time.Time
}

const (
	// A viewer that gets no frame for about 3 s sends a PLI by itself (Chrome,
	// Firefox). A PLI/FIR this long after the last sample is taken for that.
	idlePictureLoss = 2500 * time.Millisecond
	// idleAnswerEvery is the least time between two answers to it.
	idleAnswerEvery = 30 * time.Second
)

// answersIdle decides about a PLI/FIR from the viewer's idle timer. Each answer
// starts that timer again, so answering all of them would send a keyframe every
// few seconds for as long as the screen is still. Only the first one of a still
// period is answered (the last frame before it may have been lost), and none
// within idleAnswerEvery of the last such answer. Others are dropped: a viewer
// that did miss something asks again as soon as it gets the next frame.
func (l *pliLimiter) answersIdle(now time.Time, answered *atomic.Bool) bool {
	if !l.idleAt.IsZero() && now.Sub(l.idleAt) < idleAnswerEvery {
		return false
	}
	if !answered.CompareAndSwap(false, true) {
		return false
	}
	l.idleAt = now
	return true
}

// due returns when a PLI/FIR that arrived at now may be answered: at once for
// the first one, for the first one after an encoder swap (so the new encoder
// gets a keyframe quickly) and after pliInterval; else when the interval is
// over. It is delayed, not dropped: on a still screen nothing else would bring
// the viewer a picture.
func (l *pliLimiter) due(now time.Time, enc *VideoEncoder) time.Time {
	if !l.last.IsZero() && enc == l.enc && now.Sub(l.last) < pliInterval {
		return l.last.Add(pliInterval)
	}
	l.last, l.enc = now, enc
	return now
}

// answerPictureLoss asks for a fresh picture for each PLI/FIR in pkts, except
// those that only tell that the screen is still.
func (s *Session) answerPictureLoss(pkts []rtcp.Packet, pli *pliLimiter) {
	for _, p := range pkts {
		switch p.(type) {
		case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
			now := time.Now()
			if last := s.lastSampleNanos.Load(); last != 0 && now.Sub(time.Unix(0, last)) >= idlePictureLoss &&
				!pli.answersIdle(now, &s.idleAnswered) {
				continue
			}
			s.requestFreshFrame(pli.due(now, s.encoder.Load()))
		}
	}
}

// buildICEConfiguration preserves the normal ICE defaults and confines isolated
// sessions to TURN, without allowing parseICEServers' STUN fallback to escape.
func buildICEConfiguration(iceServers []ICEServerConfig, relayOnly bool) (webrtc.Configuration, error) {
	config := webrtc.Configuration{ICEServers: parseICEServers(iceServers)}
	if !relayOnly {
		return config, nil
	}
	config.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	relayServers := make([]webrtc.ICEServer, 0, len(config.ICEServers))
	for _, server := range config.ICEServers {
		urls := make([]string, 0, len(server.URLs))
		for _, url := range server.URLs {
			if strings.HasPrefix(url, "turn:") || strings.HasPrefix(url, "turns:") {
				urls = append(urls, url)
			}
		}
		if len(urls) > 0 {
			server.URLs = urls
			relayServers = append(relayServers, server)
		}
	}
	if len(relayServers) == 0 {
		return webrtc.Configuration{}, errors.New("remote desktop needs the TURN relay while this device is isolated: no TURN server in the session offer")
	}
	config.ICEServers = relayServers
	return config, nil
}
