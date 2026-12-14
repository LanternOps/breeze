//go:build windows && !cgo

package desktop

import (
	"errors"
	"testing"
)

// These exercise the real dxgiCapturer.captureCurrentFrame, not a fake. The
// live ones need an interactive desktop and skip where GDI has nothing to
// capture; remote/desktop is excluded from the Windows CI job (#2523), so run
// them by hand on a signed-in Windows host:
//
//	CGO_ENABLED=0 go test ./internal/remote/desktop/ -run 'DXGIOneShot' -v

// Removing or renaming the DXGI fallback must break the build, not silently
// drop CaptureOneShot back to "no frame".
var _ oneShotFallbackCapturer = (*dxgiCapturer)(nil)

func TestDXGIOneShotFallbackDeclinesWhenNotApplicable(t *testing.T) {
	onGDI := &gdiCapturer{}
	defer onGDI.Close()
	primary := primaryMonitorHandle()
	notPrimary := ^uintptr(0) // never a live HMONITOR
	cases := []struct {
		name string
		c    *dxgiCapturer
	}{
		{"output monitor unknown", &dxgiCapturer{width: 1920, height: 1080}},
		{"output is not the primary monitor", &dxgiCapturer{config: CaptureConfig{DisplayIndex: 0}, width: 1920, height: 1080, outputMonitor: notPrimary}},
		{"unknown width", &dxgiCapturer{height: 1080, outputMonitor: primary}},
		{"unknown height", &dxgiCapturer{width: 1920, outputMonitor: primary}},
		{"already on GDI", &dxgiCapturer{width: 1920, height: 1080, outputMonitor: primary, gdiFallback: onGDI}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			img, err := tc.c.captureCurrentFrame()
			if img != nil || err != nil {
				t.Fatalf("captureCurrentFrame() = (%v, %v), want (nil, nil)", img != nil, err)
			}
		})
	}
}

// primaryFrameSizeOrSkip returns the size a GDI frame of the primary screen
// has on this host, or skips when there is no capturable desktop.
func primaryFrameSizeOrSkip(t *testing.T) (int, int) {
	t.Helper()
	g := &gdiCapturer{}
	defer g.Close()
	img, err := g.Capture()
	if err != nil {
		t.Fatalf("GDI Capture: %v", err)
	}
	if img == nil {
		t.Skipf("no GDI frame on this host (no capturable desktop?): %v", g.LastCaptureError())
	}
	defer captureImagePool.Put(img)
	return img.Rect.Dx(), img.Rect.Dy()
}

func TestDXGIOneShotFallbackReturnsPrimaryFrame(t *testing.T) {
	w, h := primaryFrameSizeOrSkip(t)
	c := &dxgiCapturer{width: w, height: h, outputMonitor: primaryMonitorHandle()}

	img, err := c.captureCurrentFrame()
	if err != nil {
		t.Fatalf("captureCurrentFrame: %v", err)
	}
	if img == nil {
		t.Fatal("captureCurrentFrame returned no frame on a host where GDI captures")
	}
	defer captureImagePool.Put(img)
	if img.Rect.Dx() != w || img.Rect.Dy() != h {
		t.Fatalf("frame is %dx%d, want %dx%d", img.Rect.Dx(), img.Rect.Dy(), w, h)
	}
}

// A frame whose size differs from the DXGI capturer's bounds is another
// display's (or a stale mode's) pixels and must be refused, not returned.
func TestDXGIOneShotFallbackRefusesSizeMismatch(t *testing.T) {
	w, h := primaryFrameSizeOrSkip(t)
	c := &dxgiCapturer{width: w + 2, height: h, outputMonitor: primaryMonitorHandle()}

	img, err := c.captureCurrentFrame()
	if img != nil {
		captureImagePool.Put(img)
		t.Fatalf("captureCurrentFrame returned a %dx%d frame for a %dx%d display", img.Rect.Dx(), img.Rect.Dy(), w+2, h)
	}
	if !errors.Is(err, ErrOneShotNoFrame) {
		t.Fatalf("err = %v, want ErrOneShotNoFrame", err)
	}
}

// End to end through the production constructor and the one-shot entry point,
// called exactly as the AI tools call it: once, on a fresh capturer. On a host
// whose desktop is idle, DXGI's first frame is nil and CaptureOneShot must
// still return a frame at the capturer's own bounds.
func TestDXGIOneShotEndToEndOnIdleDesktop(t *testing.T) {
	primaryFrameSizeOrSkip(t) // skip where there is no capturable desktop

	capturer, err := NewScreenCapturer(DefaultConfig())
	if err != nil {
		t.Fatalf("NewScreenCapturer: %v", err)
	}
	defer capturer.Close()
	dc, ok := capturer.(*dxgiCapturer)
	if !ok {
		t.Fatalf("NewScreenCapturer returned %T, want *dxgiCapturer", capturer)
	}
	dc.mu.Lock()
	onGDI, outputMonitor := dc.gdiFallback != nil, dc.outputMonitor
	dc.mu.Unlock()
	if onGDI {
		t.Skip("DXGI unavailable on this host (capturer is on its GDI fallback)")
	}
	if outputMonitor == 0 {
		t.Fatal("DXGI output monitor was not recorded at init")
	}
	t.Logf("display 0 output is primary monitor: %v", outputMonitor == primaryMonitorHandle())

	// No warm-up Capture: the AI tools call CaptureOneShot on a fresh
	// capturer, and a warm-up would let DXGI's second acquire hide the bug.
	img, err := CaptureOneShot(capturer)
	if err != nil {
		t.Fatalf("CaptureOneShot: %v", err)
	}
	if img == nil {
		t.Fatal("CaptureOneShot returned no frame and no error")
	}
	defer captureImagePool.Put(img)
	w, h, err := capturer.GetScreenBounds()
	if err != nil {
		t.Fatalf("GetScreenBounds: %v", err)
	}
	if img.Rect.Dx() != w || img.Rect.Dy() != h {
		t.Fatalf("frame is %dx%d, want capturer bounds %dx%d", img.Rect.Dx(), img.Rect.Dy(), w, h)
	}
}
