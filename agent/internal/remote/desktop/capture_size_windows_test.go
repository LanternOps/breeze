//go:build windows && !cgo

package desktop

import "testing"

// CaptureSize must agree with the capturer on whatever screen the test host
// has. The capturer's GDI fallback reports the size before rounding to even.
func TestCaptureSizeMatchesTheCapturerWindows(t *testing.T) {
	c, err := NewScreenCapturer(DefaultConfig())
	if err != nil {
		t.Skipf("no capturer: %v", err)
	}
	defer c.Close()
	bw, bh, err := c.GetScreenBounds()
	if err != nil {
		t.Skipf("no screen: %v", err)
	}
	wantW, wantH := AlignEven(bw, bh)
	if w, h, err := CaptureSize(0); err != nil || w != wantW || h != wantH {
		t.Errorf("CaptureSize(0) = %dx%d, %v; the capturer says %dx%d", w, h, err, wantW, wantH)
	}
}
