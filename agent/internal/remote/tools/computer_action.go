package tools

import (
	"errors"
	"fmt"
	"image"
	"log/slog"
	"runtime"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// ComputerAction executes an input action using a standalone capturer.
// Use ComputerActionWithCapture when a WebRTC session may be active.
func ComputerAction(payload map[string]any) CommandResult {
	return ComputerActionWithCapture(payload, nil)
}

// ComputerActionWithCapture executes an input action on the device and
// optionally captures a screenshot afterward. If capFn is non-nil and
// succeeds, it reuses the active session's capturer for the screenshot
// instead of creating a new one (which would conflict with the WebRTC
// session's capture pipeline).
func ComputerActionWithCapture(payload map[string]any, capFn CaptureFunc) CommandResult {
	start := time.Now()

	action := GetPayloadString(payload, "action", "")
	if action == "" {
		return NewErrorResult(fmt.Errorf("missing required field: action"), 0)
	}

	// Coordinates are strict-parsed: absent still means 0 (correct for
	// non-positional actions like screenshot/key/type), but a malformed value
	// must not silently become 0 — that would land a real click at the screen's
	// top-left corner instead of where the caller aimed (issue #3373).
	x, err := ParsePayloadInt(payload, "x", 0)
	if err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}
	y, err := ParsePayloadInt(payload, "y", 0)
	if err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}
	text := GetPayloadString(payload, "text", "")
	key := GetPayloadString(payload, "key", "")
	modifiers := GetPayloadStringSlice(payload, "modifiers")
	scrollDelta := GetPayloadInt(payload, "scrollDelta", 0)
	monitor := GetPayloadInt(payload, "monitor", 0)
	captureAfter := GetPayloadBool(payload, "captureAfter", true)
	captureDelayMs := GetPayloadInt(payload, "captureDelayMs", 500)
	text, key, modifiers, err = validateComputerActionInput(text, key, modifiers)
	if err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Read once, so that the size used here and the origin added later belong
	// to the same desktop.
	secureDesktop := false
	if isPointerAction(action) {
		secureDesktop = inputOS == "windows" && onSecureDesktop()
		x, y = pictureToDisplay(monitor, secureDesktop, x, y,
			GetPayloadInt(payload, "coordinateSpaceWidth", 0),
			GetPayloadInt(payload, "coordinateSpaceHeight", 0))
	}

	// Clamp capture delay
	if captureDelayMs < 0 {
		captureDelayMs = 0
	}
	if captureDelayMs > 3000 {
		captureDelayMs = 3000
	}

	// Execute the input action (skip for screenshot-only)
	if action != "screenshot" {
		if err := executeInputAction(monitor, secureDesktop, action, x, y, text, key, modifiers, scrollDelta); err != nil {
			return NewErrorResult(fmt.Errorf("input action %q failed: %w", action, err), time.Since(start).Milliseconds())
		}

		// Wait for UI to settle before capturing
		if captureAfter && captureDelayMs > 0 {
			time.Sleep(time.Duration(captureDelayMs) * time.Millisecond)
		}
	}

	resp := ComputerActionResponse{
		ActionExecuted: action,
	}

	// Capture screenshot if requested
	if captureAfter {
		screenshot, err := captureScreenshotWithFn(monitor, capFn)
		if err != nil {
			resp.ScreenshotError = fmt.Sprintf("action succeeded but screenshot failed: %v", err)
		} else {
			resp.Screenshot = screenshot
		}
	}

	return NewSuccessResult(resp, time.Since(start).Milliseconds())
}

func validateComputerActionInput(text, key string, modifiers []string) (string, string, []string, error) {
	var truncated bool
	if text, truncated = truncateStringBytes(text, maxComputerActionTextBytes); truncated {
		return "", "", nil, fmt.Errorf("computer action text exceeds maximum size of %d bytes", maxComputerActionTextBytes)
	}
	if key, truncated = truncateStringBytes(key, maxComputerActionKeyBytes); truncated {
		return "", "", nil, fmt.Errorf("computer action key exceeds maximum size of %d bytes", maxComputerActionKeyBytes)
	}
	if len(modifiers) > maxComputerActionModifiers {
		return "", "", nil, fmt.Errorf("computer action has too many modifiers: %d (max %d)", len(modifiers), maxComputerActionModifiers)
	}

	validated := make([]string, 0, len(modifiers))
	for _, modifier := range modifiers {
		v, changed := truncateStringBytes(modifier, maxComputerActionKeyBytes)
		if changed {
			return "", "", nil, fmt.Errorf("computer action modifier exceeds maximum size of %d bytes", maxComputerActionKeyBytes)
		}
		validated = append(validated, v)
	}

	return text, key, validated, nil
}

// Test seams.
var (
	newInputHandler    = desktop.NewInputHandler
	screenOrigin       = desktop.GetScreenOrigin
	findScreenOrigin   = desktop.FindScreenOrigin
	onSecureDesktop    = desktop.OnSecureInputDesktop
	captureSize        = desktop.CaptureSize
	primaryCaptureSize = desktop.PrimaryCaptureSize
	inputOS            = runtime.GOOS
)

// isPointerAction reports whether action uses x and y.
func isPointerAction(action string) bool {
	switch action {
	case "left_click", "right_click", "middle_click", "double_click", "mouse_move", "scroll":
		return true
	}
	return false
}

// pictureToDisplay scales x and y from the picture the AI aimed in to pixels of
// the display, relative to the display's top-left corner.
//
// Without a coordinate space (spaceW x spaceH) x and y are positions in the
// picture a screenshot of that display would return now. The agent works out
// that picture's size itself, from the display's size and pictureSize: the
// caller only sees the picture (#15114). A coordinate space in the payload is
// used instead when it is given.
//
// On a Windows secure desktop the picture shows the primary display whatever
// display was asked for. A display whose size is not known is not scaled.
func pictureToDisplay(monitor int, secureDesktop bool, x, y, spaceW, spaceH int) (int, int) {
	var displayW, displayH int
	var err error
	if secureDesktop {
		displayW, displayH, err = primaryCaptureSize()
	} else {
		displayW, displayH, err = captureSize(monitor)
	}
	if err != nil {
		slog.Warn("cannot read the display size, pointer position is not scaled",
			"monitor", monitor, "secureDesktop", secureDesktop, "error", err.Error())
		return x, y
	}
	if spaceW <= 0 || spaceH <= 0 {
		spaceW, spaceH, _ = pictureSize(displayW, displayH)
	}
	if spaceW == displayW && spaceH == displayH {
		return x, y
	}
	scaledX, scaledY := scalePosition(x, spaceW, displayW), scalePosition(y, spaceH, displayH)
	slog.Debug("scaled pointer position from picture to display",
		"x", x, "y", y, "scaledX", scaledX, "scaledY", scaledY,
		"picture", fmt.Sprintf("%dx%d", spaceW, spaceH),
		"display", fmt.Sprintf("%dx%d", displayW, displayH))
	return scaledX, scaledY
}

// scalePosition maps pixel v of a from-pixel axis to a to-pixel axis: the pixel
// ScaleImageFast took it from. A v outside the axis counts as its nearest edge,
// so the result is always on the display.
func scalePosition(v, from, to int) int {
	return min(max(v, 0), from-1) * to / from
}

// windowsPointerTarget moves x and y, pixels of the given display, to the
// virtual screen. It adds the origin itself because the Windows handler
// applies SetDisplayOffset only to viewer events (HandleEvent), not to the
// Send* calls used here (#15100). Without an origin a display other than 0 is
// refused: the input would land on the wrong display.
//
// On a secure desktop x and y already are the position: the frame is captured
// from the primary display's origin whatever display was asked for.
func windowsPointerTarget(monitor int, secureDesktop bool, x, y int) (int, int, error) {
	if secureDesktop {
		return x, y, nil
	}
	originX, originY, err := findScreenOrigin(monitor)
	if err != nil {
		if monitor != 0 {
			return 0, 0, fmt.Errorf("cannot read the position of display %d, no input was sent: %w", monitor, err)
		}
		slog.Warn("cannot read the position of display 0, using 0,0", "error", err.Error())
	}
	return x + originX, y + originY, nil
}

func executeInputAction(monitor int, secureDesktop bool, action string, x, y int, text, key string, modifiers []string, scrollDelta int) error {
	if inputOS == "windows" && isPointerAction(action) {
		var err error
		if x, y, err = windowsPointerTarget(monitor, secureDesktop, x, y); err != nil {
			return err
		}
	}

	input := newInputHandler("user_session")
	// x and y are relative to the captured frame, which on Linux shows only the
	// selected monitor (#13052).
	if inputOS == "linux" {
		input.SetDisplayOffset(screenOrigin(monitor))
	}

	switch action {
	case "left_click":
		return input.SendMouseClick(x, y, "left")

	case "right_click":
		return input.SendMouseClick(x, y, "right")

	case "middle_click":
		return input.SendMouseClick(x, y, "middle")

	case "double_click":
		if err := input.SendMouseClick(x, y, "left"); err != nil {
			return err
		}
		time.Sleep(50 * time.Millisecond)
		return input.SendMouseClick(x, y, "left")

	case "mouse_move":
		return input.SendMouseMove(x, y)

	case "scroll":
		return input.SendMouseScroll(x, y, scrollDelta)

	case "key":
		if key == "" {
			return fmt.Errorf("key field is required for key action")
		}
		return input.SendKeyPress(key, modifiers)

	case "type":
		if text == "" {
			return fmt.Errorf("text field is required for type action")
		}
		// InjectText picks the most faithful primitive the platform offers —
		// literal Unicode injection where available, per-character key
		// synthesis only as a last resort. Sharing it with the viewer's Paste
		// Text path means macOS AI typing also stops round-tripping through the
		// US-ANSI keycode table (issue #4089), and newlines in the text become
		// real Return presses instead of literal U+000A.
		return desktop.InjectText(input, text)

	default:
		return fmt.Errorf("unknown action: %s", action)
	}
}

// captureScreenshotWithFn captures a screenshot, preferring capFn if provided.
// Falls back to creating a standalone capturer when capFn is nil or fails.
func captureScreenshotWithFn(monitor int, capFn CaptureFunc) (*ScreenshotResponse, error) {
	var img *image.RGBA
	var width, height int

	// Try injected capture function first (reuses active session's capturer)
	if capFn != nil {
		var err error
		img, width, height, err = capFn(monitor)
		if err == nil {
			return encodeScreenshotResponse(img, width, height, monitor)
		}
		// Only fall back to standalone capturer if no session exists.
		// If a session IS active but errored, standalone would destroy its
		// shared global capture state — the exact bug this fix prevents.
		if !errors.Is(err, desktop.ErrNoActiveSession) {
			slog.Warn("session capturer failed (standalone fallback unsafe)",
				"monitor", monitor, "error", err.Error())
			return nil, fmt.Errorf("active session capture failed: %w", err)
		}
	}

	// Standalone capture path
	cfg := desktop.DefaultConfig()
	cfg.Quality = 85
	cfg.DisplayIndex = monitor

	capturer, err := desktop.NewScreenCapturer(cfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create screen capturer: %w", err)
	}
	defer capturer.Close()

	img, err = desktop.CaptureOneShot(capturer)
	if err != nil {
		return nil, fmt.Errorf("failed to capture screen: %w", err)
	}
	if img == nil {
		return nil, errNoFrame
	}

	width, height, err = capturer.GetScreenBounds()
	if err != nil {
		return nil, fmt.Errorf("failed to get screen bounds: %w", err)
	}

	return encodeScreenshotResponse(img, width, height, monitor)
}
