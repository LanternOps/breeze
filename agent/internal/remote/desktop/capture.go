package desktop

import (
	"fmt"
	"image"
)

// ScreenCapturer defines the interface for screen capture implementations
type ScreenCapturer interface {
	// Capture captures the screen and returns an image
	Capture() (*image.RGBA, error)

	// CaptureRegion captures a specific region of the screen
	CaptureRegion(x, y, width, height int) (*image.RGBA, error)

	// GetScreenBounds returns the screen dimensions
	GetScreenBounds() (width, height int, err error)

	// Close releases any resources held by the capturer
	Close() error
}

// CaptureConfig holds configuration for screen capture
type CaptureConfig struct {
	// DisplayIndex specifies which display to capture (0 = primary)
	DisplayIndex int

	// DesktopContext selects the macOS capture strategy for the current helper.
	// "user_session" uses the interactive logged-in desktop path, while
	// "login_window" uses the login UI path.
	DesktopContext string

	// Quality specifies the JPEG quality (1-100) if encoding to JPEG
	Quality int

	// ScaleFactor for downscaling the capture (1.0 = full resolution)
	ScaleFactor float64
}

// DefaultConfig returns a default capture configuration
func DefaultConfig() CaptureConfig {
	return CaptureConfig{
		DisplayIndex:   0,
		DesktopContext: "user_session",
		Quality:        80,
		ScaleFactor:    1.0,
	}
}

// NewScreenCapturer creates a new platform-specific screen capturer
func NewScreenCapturer(config CaptureConfig) (ScreenCapturer, error) {
	return newPlatformCapturer(config)
}

// CaptureProbeOptions selects what a capability probe may do.
type CaptureProbeOptions struct {
	// AllowScreenCaptureKit lets the macOS 14+ user-session probe try
	// ScreenCaptureKit, once, before CoreGraphics. Leave it false for every
	// permission check: on Sequoia a ScreenCaptureKit call can raise macOS's
	// own screen-recording consent dialog, and for the bare helper binary
	// that approval does not persist, so a check that touches it re-prompts
	// the user on every run (#8058). Only an explicit operator probe (the
	// desktop helper CLI's `probe --sck`) sets it; a real capture session
	// picks its backend in newPlatformCapturer instead. Ignored elsewhere.
	AllowScreenCaptureKit bool
}

// CaptureProbeReport is the outcome of ProbeCapture.
type CaptureProbeReport struct {
	// Granted is true when a backend produced a frame.
	Granted bool
	// Backend names the backend that produced it ("screencapturekit",
	// "coregraphics", or "platform" where the OS has one backend).
	Backend string
	// ScreenCaptureKitCalls counts how many times the probe opened a
	// ScreenCaptureKit capturer.
	ScreenCaptureKitCalls int
}

// ProbeCapture performs a real capture attempt and reports which backend, if
// any, produced a frame. Only the CLI probe calls it: the helper's permission
// checks use CheckCaptureAccess, which never captures (#8390).
//
// By default that is a single attempt with the backend NewScreenCapturer
// selects. A platform can install platformCaptureProbePlan to choose the
// backends: macOS does, to keep permission checks off ScreenCaptureKit and to
// fall back to CoreGraphics when ScreenCaptureKit cannot capture (#6105).
func ProbeCapture(config CaptureConfig, opts CaptureProbeOptions) (CaptureProbeReport, error) {
	plan := defaultCaptureProbePlan(config)
	if platformCaptureProbePlan != nil {
		plan = platformCaptureProbePlan(config, opts)
	}
	res, err := probeCaptureBackends(plan)
	report := CaptureProbeReport{Granted: err == nil, Backend: res.backend}
	if plan.primary.name == captureBackendScreenCaptureKit {
		report.ScreenCaptureKitCalls = res.primaryOpens
	}
	if err != nil {
		return report, err
	}
	if plan.onSuccess != nil {
		plan.onSuccess(res)
	}
	return report, nil
}

// platformCaptureProbePlan, when non-nil, supplies the backend ordering for
// ProbeCapture. Installed from init() by platforms that need more than one
// backend (capture_darwin.go).
var platformCaptureProbePlan func(CaptureConfig, CaptureProbeOptions) captureProbePlan

// defaultCaptureProbePlan is the historical probe: one attempt, no fallback.
func defaultCaptureProbePlan(config CaptureConfig) captureProbePlan {
	return captureProbePlan{
		primary: captureProbeBackend{
			name: "platform",
			open: func() (ScreenCapturer, error) { return NewScreenCapturer(config) },
		},
		primaryAttempts: 1,
	}
}

// exclusiveCapturer is a capturer that holds the process's one capture slot
// until Close (macOS): no other capturer can open while it is alive.
type exclusiveCapturer interface{ holdsExclusiveCapture() }

// BGRAProvider is implemented by capturers that produce BGRA pixel data
// (stored in image.RGBA.Pix). This lets the encoder skip the BGRA→RGBA
// conversion and go directly to BGRA→NV12.
type BGRAProvider interface {
	IsBGRA() bool
}

// TightLoopHint is implemented by capturers that internally block waiting for
// new frames (e.g. DXGI AcquireNextFrame). This allows the caller to run a
// tight capture loop without a ticker.
//
// Implementations should return false when operating in a non-blocking fallback
// mode (e.g. DXGI capturer falling back to GDI) to avoid busy loops.
type TightLoopHint interface {
	TightLoop() bool
}

// LatestFrameProvider is implemented by capturers whose Capture() reports an
// unchanged screen as (nil, nil) and so cannot serve a one-shot consumer that
// shares the capturer with the streaming loop (the loop may already have taken
// the frame). CaptureLatest always returns the current frame, changed or not,
// and does not affect what the next Capture() returns. The macOS SCStream
// capturer implements it (#5928).
type LatestFrameProvider interface {
	CaptureLatest() (*image.RGBA, error)
}

// FrameChangeHint is implemented by capturers that can report whether new
// frames are available without a full pixel-level comparison (e.g. DXGI
// AccumulatedFrames). When Capture() returns nil,nil the caller should skip
// encoding entirely.
type FrameChangeHint interface {
	AccumulatedFrames() uint32
}

// TextureProvider is implemented by capturers that can provide raw GPU
// textures for zero-copy GPU encoding pipelines.
type TextureProvider interface {
	// CaptureTexture acquires a frame and copies it to the staging texture.
	// Returns a BGRA GPU texture handle. Returns 0, nil when no new frame
	// is available. Caller must call ReleaseTexture() when done.
	CaptureTexture() (texture uintptr, err error)
	// ReleaseTexture releases the DXGI frame acquired by CaptureTexture.
	ReleaseTexture()
	// GetD3D11Device returns the D3D11 device handle.
	GetD3D11Device() uintptr
	// GetD3D11Context returns the immediate device context handle.
	GetD3D11Context() uintptr
}

// NOTE: a DirtyRectProvider interface (DirtyRects() []image.Rectangle) used to
// live here, but nothing ever consumed it and the DXGI capturer paid a per-frame
// COM call + allocations to populate it. Removed until region-based encoding
// actually lands; the fetch helper survives in dxgi_dirty_rects_windows.go.

// CursorProvider is implemented by capturers that can report the system cursor
// position for real-time cursor streaming to the viewer. This enables the viewer
// to render the cursor as a local overlay independent of the video frame rate.
type CursorProvider interface {
	CursorPosition() (x, y int32, visible bool)
}

// CursorShapeProvider is implemented by capturers that can report the current
// system cursor shape (arrow, text, hand, resize, etc.). The shape string maps
// directly to CSS cursor values on the viewer side. Returns "default" when the
// cursor shape cannot be determined.
type CursorShapeProvider interface {
	CursorShape() string
}

// DesktopSwitchNotifier is implemented by capturers that detect Windows desktop
// transitions (Default ↔ Winlogon/Screen-saver). This enables the session to
// reset cursor/input offsets and force keyframes on secure desktop transitions.
type DesktopSwitchNotifier interface {
	// ConsumeDesktopSwitch returns true once after each desktop switch.
	ConsumeDesktopSwitch() bool
	// OnSecureDesktop returns true when capturing a secure desktop (Winlogon, Screen-saver).
	OnSecureDesktop() bool
}

// ErrNotSupported is returned when screen capture is not supported on the platform
var ErrNotSupported = fmt.Errorf("screen capture not supported on this platform")

// ErrPermissionDenied is returned when screen capture permissions are not granted
var ErrPermissionDenied = fmt.Errorf("screen capture permission denied")

// ErrDisplayNotFound is returned when the specified display is not found
var ErrDisplayNotFound = fmt.Errorf("display not found")

// ErrNoActiveSession is returned when CaptureScreenshot is called but no
// WebRTC desktop session is currently active.
var ErrNoActiveSession = fmt.Errorf("no active desktop session")

// lastCaptureErrorReporter is implemented by capturers that deliberately report
// a failed frame as (nil, nil) — "no frame yet" — instead of as an error, so a
// transient outage does not tear down a live session. The Windows GDI fallback
// does this for secure-desktop transitions (capture_windows_nocgo.go).
//
// Swallowing the error costs nothing while frames eventually arrive. It costs a
// great deal when they never do: the startup probe gives up, and the only text
// left is probeCapture's generic "produced no frame after N attempts", which
// says a desktop could not be captured but not why. That is exactly how #5284
// presented — a Winlogon console failing every single frame inside GetDIBits
// reached the technician as "This remote session has ended", with the Win32
// failure visible only in the endpoint's own helper log.
type lastCaptureErrorReporter interface {
	// LastCaptureError returns the most recent error the capturer reported as a
	// nil frame, or nil if it has not swallowed one.
	LastCaptureError() error
}

// captureWarningReporter is implemented by capturers that can deliver frames
// they cannot vouch for: the Windows GDI capturer, when its thread could not
// confirm it was on the input desktop, so a frame may be black or show the
// wrong desktop (#8434). That is not a capture failure, and it is kept apart
// from LastCaptureError on purpose: the no-video stop reason and the startup
// probe read LastCaptureError to say why frames stopped, and frames that are
// still arriving are not that.
type captureWarningReporter interface {
	// CaptureWarning returns why the frames being delivered may be wrong, or
	// nil once a frame is clean.
	CaptureWarning() error
}

// captureWarningText returns capturer's current CaptureWarning text, or ""
// when it has none, does not implement captureWarningReporter, or is nil. The
// periodic metrics line carries it, so a technician looking at a black picture
// can find the reason in Agent Logs while the session runs.
func captureWarningText(capturer ScreenCapturer) string {
	if capturer == nil {
		return ""
	}
	reporter, ok := capturer.(captureWarningReporter)
	if !ok {
		return ""
	}
	if warning := reporter.CaptureWarning(); warning != nil {
		return warning.Error()
	}
	return ""
}

// describeCaptureFailure augments a probe failure with the last error the
// capturer swallowed, when it kept one.
//
// The text this produces is not just for the log. The agent returns it over IPC
// as the desktop-start failure, the API stores it in remote_sessions.errorMessage,
// and the viewer renders it to the technician verbatim — so it is written to be
// short and to name the failing Win32 call and its error code, and to carry no
// handle values, which would mean nothing to the reader.
func describeCaptureFailure(capturer ScreenCapturer, probeErr error) error {
	if probeErr == nil {
		return nil
	}
	reporter, ok := capturer.(lastCaptureErrorReporter)
	if !ok {
		return probeErr
	}
	last := reporter.LastCaptureError()
	if last == nil {
		return probeErr
	}
	return fmt.Errorf("%w (last capture error: %w)", probeErr, last)
}

// swallowedCaptureError returns the text of the most recent error capturer
// reported as a nil frame (see lastCaptureErrorReporter), or "" when the
// capturer kept none, or does not implement the optional interface at all
// (e.g. DXGI, which returns real errors instead of swallowing them), or is
// nil.
//
// This is the mid-session counterpart to describeCaptureFailure: the no-video
// watchdog (session_capture.go, #5300) uses it to give Session.StopWithReason
// the same swallowed Win32 detail the startup probe attaches on the way in.
func swallowedCaptureError(capturer ScreenCapturer) string {
	if capturer == nil {
		return ""
	}
	reporter, ok := capturer.(lastCaptureErrorReporter)
	if !ok {
		return ""
	}
	last := reporter.LastCaptureError()
	if last == nil {
		return ""
	}
	return last.Error()
}
