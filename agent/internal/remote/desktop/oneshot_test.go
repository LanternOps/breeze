package desktop

import (
	"errors"
	"image"
	"strings"
	"testing"
)

// idleCapturer models a fresh DXGI capturer on an idle desktop: Capture
// reports "no new frame" as (nil, nil) for the first emptyFrames calls.
type idleCapturer struct {
	emptyFrames int
	calls       int
	err         error
	lastErr     error
}

func (c *idleCapturer) Capture() (*image.RGBA, error) {
	c.calls++
	if c.err != nil {
		return nil, c.err
	}
	if c.calls <= c.emptyFrames {
		return nil, nil
	}
	return image.NewRGBA(image.Rect(0, 0, 4, 4)), nil
}
func (c *idleCapturer) CaptureRegion(x, y, w, h int) (*image.RGBA, error) { return nil, nil }
func (c *idleCapturer) GetScreenBounds() (int, int, error)                { return 4, 4, nil }
func (c *idleCapturer) Close() error                                      { return nil }
func (c *idleCapturer) LastCaptureError() error                           { return c.lastErr }

// fallbackCapturer never produces a changed frame, like DXGI on a static
// screen, but can read the current pixels through its fallback.
type fallbackCapturer struct {
	idleCapturer
	fallbackImg   *image.RGBA
	fallbackErr   error
	fallbackCalls int
}

func (c *fallbackCapturer) captureCurrentFrame() (*image.RGBA, error) {
	c.fallbackCalls++
	return c.fallbackImg, c.fallbackErr
}

func TestCaptureOneShotReturnsFirstFrame(t *testing.T) {
	c := &idleCapturer{}
	img, err := CaptureOneShot(c)
	if err != nil || img == nil {
		t.Fatalf("CaptureOneShot = (%v, %v), want a frame", img, err)
	}
	if c.calls != 1 {
		t.Fatalf("Capture calls = %d, want 1", c.calls)
	}
}

// The reported case: an idle, unlocked desktop where DXGI never reports a
// changed frame. A single Capture() turned that into "screen capture returned
// no frame"; the one-shot path must read the current pixels instead.
func TestCaptureOneShotUsesFallbackOnStaticScreen(t *testing.T) {
	want := image.NewRGBA(image.Rect(0, 0, 8, 8))
	c := &fallbackCapturer{idleCapturer: idleCapturer{emptyFrames: 1 << 30}, fallbackImg: want}
	img, err := CaptureOneShot(c)
	if err != nil {
		t.Fatalf("CaptureOneShot: %v", err)
	}
	if img != want {
		t.Fatal("CaptureOneShot did not return the fallback frame")
	}
	if c.calls != oneShotCaptureAttempts || c.fallbackCalls != 1 {
		t.Fatalf("calls = %d capture, %d fallback; want %d, 1", c.calls, c.fallbackCalls, oneShotCaptureAttempts)
	}
}

func TestCaptureOneShotSkipsFallbackWhenFrameArrives(t *testing.T) {
	c := &fallbackCapturer{fallbackImg: image.NewRGBA(image.Rect(0, 0, 1, 1))}
	if _, err := CaptureOneShot(c); err != nil {
		t.Fatalf("CaptureOneShot: %v", err)
	}
	if c.fallbackCalls != 0 {
		t.Fatalf("fallback calls = %d, want 0", c.fallbackCalls)
	}
}

func TestCaptureOneShotHardErrorFailsFast(t *testing.T) {
	boom := errors.New("device removed")
	c := &fallbackCapturer{idleCapturer: idleCapturer{err: boom}}
	if _, err := CaptureOneShot(c); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
	if c.calls != 1 || c.fallbackCalls != 0 {
		t.Fatalf("calls = %d capture, %d fallback; want 1, 0", c.calls, c.fallbackCalls)
	}
}

func TestCaptureOneShotFallbackErrorReturned(t *testing.T) {
	boom := errors.New("BitBlt failed")
	c := &fallbackCapturer{idleCapturer: idleCapturer{emptyFrames: 1 << 30}, fallbackErr: boom}
	if _, err := CaptureOneShot(c); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
}

// With no fallback and no frame, the error keeps the "no frame" sentinel and
// carries the capturer's swallowed cause (e.g. a GDI Win32 failure on a
// secure desktop) instead of dropping it.
func TestCaptureOneShotNoFrameCarriesSwallowedCause(t *testing.T) {
	cause := errors.New("SetThreadDesktop: Access is denied")
	c := &idleCapturer{emptyFrames: 1 << 30, lastErr: cause}
	_, err := CaptureOneShot(c)
	if !errors.Is(err, ErrOneShotNoFrame) || !errors.Is(err, cause) {
		t.Fatalf("err = %v, want ErrOneShotNoFrame wrapping %v", err, cause)
	}
	if !strings.Contains(err.Error(), "Access is denied") {
		t.Fatalf("err text %q lacks cause", err)
	}
}

// bgraCapturer hands back one BGRA frame from Capture, like DXGI and X11.
type bgraCapturer struct {
	fallbackCapturer
	bgra bool
}

func (c *bgraCapturer) Capture() (*image.RGBA, error) {
	c.calls++
	if c.calls <= c.emptyFrames {
		return nil, nil
	}
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	copy(img.Pix, []byte{0x10, 0x20, 0x30, 0xff}) // B, G, R, A
	return img, nil
}
func (c *bgraCapturer) IsBGRA() bool { return c.bgra }

// The screenshot callers JPEG-encode Pix as RGBA, so a BGRA Capture() frame
// must come back with red and blue swapped, and an RGBA one untouched.
func TestCaptureOneShotReturnsRGBAFromBGRACapturer(t *testing.T) {
	for _, tc := range []struct {
		bgra bool
		want []byte
	}{
		{true, []byte{0x30, 0x20, 0x10, 0xff}},
		{false, []byte{0x10, 0x20, 0x30, 0xff}},
	} {
		img, err := CaptureOneShot(&bgraCapturer{bgra: tc.bgra})
		if err != nil || img == nil {
			t.Fatalf("bgra=%v: CaptureOneShot = (%v, %v)", tc.bgra, img != nil, err)
		}
		if string(img.Pix) != string(tc.want) {
			t.Errorf("bgra=%v: Pix = % x, want % x", tc.bgra, img.Pix, tc.want)
		}
	}
}

// The fallback frame is already RGBA and must not be swapped, even though the
// capturer reports BGRA for its Capture() frames.
func TestCaptureOneShotLeavesFallbackFrameRGBA(t *testing.T) {
	fb := image.NewRGBA(image.Rect(0, 0, 1, 1))
	copy(fb.Pix, []byte{0x30, 0x20, 0x10, 0xff})
	c := &bgraCapturer{bgra: true}
	c.emptyFrames = 1 << 30
	c.fallbackImg = fb
	img, err := CaptureOneShot(c)
	if err != nil || img != fb {
		t.Fatalf("CaptureOneShot = (%v, %v), want the fallback frame", img != nil, err)
	}
	if string(img.Pix) != string([]byte{0x30, 0x20, 0x10, 0xff}) {
		t.Errorf("fallback Pix = % x, was swapped", img.Pix)
	}
}

// The CLI capture probe takes one Capture() from a fresh capturer, so on an
// idle Windows desktop it must use the same fallback as CaptureOneShot.
func TestVerifyProbeFrameUsesFallbackOnIdleDesktop(t *testing.T) {
	c := &fallbackCapturer{idleCapturer: idleCapturer{emptyFrames: 1 << 30},
		fallbackImg: image.NewRGBA(image.Rect(0, 0, 4, 4))}
	if err := verifyProbeFrame(c); err != nil {
		t.Fatalf("verifyProbeFrame: %v", err)
	}
	if c.fallbackCalls != 1 {
		t.Fatalf("fallback calls = %d, want 1", c.fallbackCalls)
	}

	none := &fallbackCapturer{idleCapturer: idleCapturer{emptyFrames: 1 << 30}}
	if err := verifyProbeFrame(none); err == nil {
		t.Fatal("verifyProbeFrame succeeded with no frame from capture or fallback")
	}
	failing := &fallbackCapturer{idleCapturer: idleCapturer{emptyFrames: 1 << 30}, fallbackErr: errors.New("gdi down")}
	if err := verifyProbeFrame(failing); err == nil || !strings.Contains(err.Error(), "gdi down") {
		t.Fatalf("verifyProbeFrame = %v, want the fallback error", err)
	}
}
