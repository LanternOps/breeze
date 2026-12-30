package desktop

import (
	"errors"
	"image"
	"strings"
	"testing"
)

// latestOnlyCapturer models the macOS SCStream capturer while the session loop
// is running: Capture() reports an unchanged screen as (nil, nil) because the
// loop already consumed the frame, but CaptureLatest() still has it (#5928).
type latestOnlyCapturer struct {
	staticTestCapturer
	captureCalls, latestCalls int
}

func (c *latestOnlyCapturer) Capture() (*image.RGBA, error) {
	c.captureCalls++
	return nil, nil
}

func (c *latestOnlyCapturer) CaptureLatest() (*image.RGBA, error) {
	c.latestCalls++
	return image.NewRGBA(image.Rect(0, 0, 8, 4)), nil
}

func TestCaptureFrameForScreenshot_UsesLatestFrameProvider(t *testing.T) {
	cap := &latestOnlyCapturer{}
	img, err := captureFrameForScreenshot(cap)
	if err != nil || img == nil {
		t.Fatalf("captureFrameForScreenshot = (%v, %v), want the latest frame", img, err)
	}
	if cap.latestCalls != 1 || cap.captureCalls != 0 {
		t.Fatalf("latest=%d capture=%d, want one CaptureLatest and no Capture (Capture would consume the stream loop's frame)",
			cap.latestCalls, cap.captureCalls)
	}
}

type nilThenFrameCapturer struct {
	staticTestCapturer
	calls int
}

func (c *nilThenFrameCapturer) Capture() (*image.RGBA, error) {
	c.calls++
	if c.calls < 3 {
		return nil, nil
	}
	return image.NewRGBA(image.Rect(0, 0, 2, 2)), nil
}

func TestCaptureFrameForScreenshot_RetriesNilFramesForOtherCapturers(t *testing.T) {
	cap := &nilThenFrameCapturer{}
	img, err := captureFrameForScreenshot(cap)
	if err != nil || img == nil {
		t.Fatalf("captureFrameForScreenshot = (%v, %v)", img, err)
	}
	if cap.calls != 3 {
		t.Fatalf("calls = %d, want retries until a frame arrives", cap.calls)
	}
}

// A screenshot during a session reads the same capturer as the stream. DXGI and
// X11 deliver BGRA there, so red and blue came back swapped (#14647, #14739).
func TestCaptureScreenshotDuringSessionReturnsRGBA(t *testing.T) {
	for _, tc := range []struct {
		name string
		bgra bool
		want []byte
	}{
		{"BGRA capturer", true, []byte{0x30, 0x20, 0x10, 0xff}},
		{"RGBA capturer", false, []byte{0x10, 0x20, 0x30, 0xff}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &SessionManager{sessions: map[string]*Session{
				"s": {isActive: true, capturer: &bgraCapturer{bgra: tc.bgra}},
			}}
			img, _, _, err := m.CaptureScreenshot(0)
			if err != nil {
				t.Fatal(err)
			}
			if string(img.Pix) != string(tc.want) {
				t.Errorf("Pix = % x, want % x", img.Pix, tc.want)
			}
		})
	}
}

// On a still screen DXGI has no frame, whatever the repaint does, so the pixels
// are read another way, and that frame is RGBA already.
func TestCaptureFrameForScreenshot_StillScreenUsesFallback(t *testing.T) {
	fb := image.NewRGBA(image.Rect(0, 0, 1, 1))
	copy(fb.Pix, []byte{0x30, 0x20, 0x10, 0xff})
	c := &bgraCapturer{bgra: true}
	c.emptyFrames = 1 << 30
	c.fallbackImg = fb
	img, err := captureFrameForScreenshot(c)
	if err != nil || img != fb {
		t.Fatalf("captureFrameForScreenshot = (%v, %v), want the fallback frame", img != nil, err)
	}
	if string(img.Pix) != string([]byte{0x30, 0x20, 0x10, 0xff}) {
		t.Errorf("fallback Pix = % x, was swapped", img.Pix)
	}
	if c.calls != 1 || c.fallbackCalls != 1 {
		t.Errorf("calls = %d, fallback calls = %d, want 1 and 1", c.calls, c.fallbackCalls)
	}
}

// A refused fallback frame does not end the request: a later frame still counts,
// and without one the error says why the fallback did not help.
func TestCaptureFrameForScreenshot_RefusedFallback(t *testing.T) {
	late := &bgraCapturer{}
	late.emptyFrames, late.fallbackErr = 2, errors.New("gdi down")
	if img, err := captureFrameForScreenshot(late); err != nil || img == nil {
		t.Errorf("with a late frame: (%v, %v), want that frame", img != nil, err)
	}
	never := &bgraCapturer{}
	never.emptyFrames, never.fallbackErr = 1<<30, errors.New("gdi down")
	if _, err := captureFrameForScreenshot(never); err == nil || !strings.Contains(err.Error(), "gdi down") {
		t.Errorf("without a frame: %v, want the fallback error", err)
	}
	if never.fallbackCalls != 1 {
		t.Errorf("fallback calls = %d, want 1", never.fallbackCalls)
	}
}
