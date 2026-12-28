package desktop

import (
	"errors"
	"image"
	"sync/atomic"
	"testing"
	"time"
)

func TestMonitorOrigin(t *testing.T) {
	monitors := []MonitorInfo{{Index: 0}, {Index: 1, X: 1280, Y: 20}}
	if x, y, err := monitorOrigin(monitors, 1); err != nil || x != 1280 || y != 20 {
		t.Fatalf("monitor 1 origin = %d,%d, %v", x, y, err)
	}
	if x, y, err := monitorOrigin(monitors, 7); err == nil || x != 0 || y != 0 {
		t.Fatalf("unknown index origin = %d,%d, %v, want 0,0 and an error", x, y, err)
	}
}

// #13052: a capturer that grabs one monitor cannot answer for another.
func TestCaptureScreenshotDoesNotBorrowAnotherMonitor(t *testing.T) {
	m := &SessionManager{sessions: map[string]*Session{"a": {
		isActive: true,
		capturer: &originCapturer{resizingCapturer: resizingCapturer{w: 1280, h: 800}},
	}}}
	if _, _, _, err := m.CaptureScreenshot(0); err != nil {
		t.Fatalf("own monitor: %v", err)
	}
	if _, _, _, err := m.CaptureScreenshot(1); !errors.Is(err, ErrNoActiveSession) {
		t.Fatalf("other monitor: err = %v, want ErrNoActiveSession", err)
	}
	m.sessions["a"].capturer = &resizingCapturer{w: 1280, h: 800}
	if _, _, _, err := m.CaptureScreenshot(1); err != nil {
		t.Fatalf("a capturer without an origin keeps the fallback: %v", err)
	}
}

// dxgiLikeCapturer stands in for the Windows DXGI capturer, which grabs one
// display but reports no origin.
type dxgiLikeCapturer struct{ resizingCapturer }

func (*dxgiLikeCapturer) capturesOwnDisplayOnly() {}

// #15100: a Windows session on one display must not answer for another, or the
// AI aims at a picture of a display its click does not go to.
func TestCaptureScreenshotOwnDisplayCapturerDoesNotStandIn(t *testing.T) {
	m := &SessionManager{sessions: map[string]*Session{"a": {
		isActive: true,
		capturer: &dxgiLikeCapturer{resizingCapturer{w: 1280, h: 800}},
	}}}
	if _, _, _, err := m.CaptureScreenshot(0); err != nil {
		t.Fatalf("own display: %v", err)
	}
	if _, _, _, err := m.CaptureScreenshot(1); !errors.Is(err, ErrNoActiveSession) {
		t.Fatalf("other display: err = %v, want ErrNoActiveSession", err)
	}
}

// A session starting on a monitor away from (0,0) is not an origin change.
func TestStartOnOffsetMonitorIsNotAnOriginChange(t *testing.T) {
	announced := recordAnnouncements(t)
	prev := applySessionDisplayOffset
	applySessionDisplayOffset = func(InputHandler, int, *atomic.Int32, *atomic.Int32) {}
	t.Cleanup(func() { applySessionDisplayOffset = prev })

	s, _, _, si := newGeometryTestSession(t, 1280, 800, "openh264")
	cap := &originCapturer{resizingCapturer: resizingCapturer{w: 1280, h: 800}, origin: image.Pt(1280, 0)}
	// As StartSession records them.
	s.capturer, s.captureCap, s.displayIndex = cap, cap, 1
	s.captureW, s.captureH = 1280, 800
	s.captureOrigin = captureOrigin(cap)
	_, geoBefore := si.Epochs()

	s.captureAndSendFrame(16 * time.Millisecond)
	if _, geo := si.Epochs(); geo != geoBefore || len(announced()) != 0 {
		t.Fatalf("first frame ran a transition: %v", announced())
	}
	cap.setOrigin(image.Pt(0, 0))
	s.captureAndSendFrame(16 * time.Millisecond)
	if got := announced(); len(got) != 1 || got[0]["reason"] != geometryReasonOriginChange {
		t.Fatalf("announcement = %v, want one origin_change", got)
	}
}
