//go:build linux

package desktop

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

// CaptureSize must be the size of the frame, for an unknown display too (the
// whole root).
func TestCaptureSizeIsTheCapturedFrameLinux(t *testing.T) {
	if _, err := x11.SelectX11Target(); err != nil {
		t.Skipf("no X display: %v", err)
	}
	for _, display := range []int{0, 1, 99} {
		cfg := DefaultConfig()
		cfg.DisplayIndex = display
		c, err := NewScreenCapturer(cfg)
		if err != nil {
			t.Skipf("no capturer: %v", err)
		}
		img, err := c.Capture()
		_ = c.Close()
		if err != nil {
			t.Fatalf("display %d: capture: %v", display, err)
		}
		w, h, err := CaptureSize(display)
		if b := img.Bounds(); err != nil || w != b.Dx() || h != b.Dy() {
			t.Errorf("display %d: CaptureSize %dx%d, %v; frame %v", display, w, h, err, b)
		}
		t.Logf("display %d: %dx%d", display, w, h)
	}
}
