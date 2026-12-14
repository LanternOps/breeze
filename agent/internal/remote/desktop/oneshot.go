package desktop

import (
	"errors"
	"image"
)

// A one-shot capture makes exactly one Capture() call, as before this path
// had a fallback, so everything up to the fallback behaves as it always has.
// A second DXGI read could take the ACCESS_LOST reinit path, whose internal
// GDI fallback is primary-only and would answer for whatever display was
// requested. No repaint and no injected input either: this path runs in a
// user's live session, often right after a computer_action input.
const oneShotCaptureAttempts = 1

// ErrOneShotNoFrame is returned (wrapped with any swallowed capture error)
// when a one-shot capture produced no image.
var ErrOneShotNoFrame = errors.New("screen capture returned no frame")

// oneShotFallbackCapturer is implemented by capturers that only report changed
// frames (Windows DXGI Desktop Duplication) and can instead read the current
// pixels some other way when nothing has changed.
type oneShotFallbackCapturer interface {
	// captureCurrentFrame returns the pixels on screen now, or (nil, nil) when
	// no reliable fallback applies (for example a non-primary display).
	captureCurrentFrame() (*image.RGBA, error)
}

// CaptureOneShot takes a single frame from a capturer the caller just created
// and owns: the AI screenshot / computer_action path used when no remote
// desktop session is streaming.
//
// A bare Capture() is not enough there. DXGI Desktop Duplication only returns a
// frame when desktop content changes, and dxgiCapturer.Capture reports both
// DXGI_ERROR_WAIT_TIMEOUT and a zero-AccumulatedFrames result as (nil, nil).
// On an idle, unlocked Windows desktop a fresh duplication's first 50 ms
// AcquireNextFrame comes back empty and the tool failed with "screen capture
// returned no frame" although capture works. When that read yields nothing, a capturer that supports it reads the current screen contents
// directly (GDI BitBlt on Windows), which does not depend on a change.
//
// A hard capture error returns immediately.
func CaptureOneShot(capturer ScreenCapturer) (*image.RGBA, error) {
	for i := 0; i < oneShotCaptureAttempts; i++ {
		img, err := capturer.Capture()
		if err != nil {
			return nil, err
		}
		if img != nil {
			return img, nil
		}
	}
	if fb, ok := capturer.(oneShotFallbackCapturer); ok {
		img, err := fb.captureCurrentFrame()
		if err != nil {
			return nil, err
		}
		if img != nil {
			return img, nil
		}
	}
	return nil, describeCaptureFailure(capturer, ErrOneShotNoFrame)
}
