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
	cases := []struct {
		name string
		c    *dxgiCapturer
	}{
		{"secondary display", &dxgiCapturer{config: CaptureConfig{DisplayIndex: 1}, width: 1920, height: 1080}},
		{"unknown width", &dxgiCapturer{height: 1080}},
		{"unknown height", &dxgiCapturer{width: 1920}},
		{"already on GDI", &dxgiCapturer{width: 1920, height: 1080, gdiFallback: onGDI}},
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
	c := &dxgiCapturer{width: w, height: h}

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
	c := &dxgiCapturer{width: w + 2, height: h}

	img, err := c.captureCurrentFrame()
	if img != nil {
		captureImagePool.Put(img)
		t.Fatalf("captureCurrentFrame returned a %dx%d frame for a %dx%d display", img.Rect.Dx(), img.Rect.Dy(), w+2, h)
	}
	if !errors.Is(err, ErrOneShotNoFrame) {
		t.Fatalf("err = %v, want ErrOneShotNoFrame", err)
	}
}
