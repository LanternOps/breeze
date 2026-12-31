//go:build darwin && cgo

package desktop

import "testing"

// CaptureSize must agree with the capturers' GetScreenBounds (NSScreen) on
// whatever screen the test host has. No capture, so no consent dialog.
func TestCaptureSizeMatchesTheCapturerDarwin(t *testing.T) {
	wantW, wantH, err := getScreenBoundsC(0)
	if err != nil {
		t.Skipf("no screen: %v", err)
	}
	if w, h, err := CaptureSize(0); err != nil || w != wantW || h != wantH {
		t.Errorf("CaptureSize(0) = %dx%d, %v; the capturer says %dx%d", w, h, err, wantW, wantH)
	}
	if w, h, err := CaptureSize(1); err == nil {
		t.Errorf("CaptureSize(1) = %dx%d, want an error", w, h)
	}
}
