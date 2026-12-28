//go:build windows && !cgo

package desktop

import (
	"image"
	"testing"
)

// These exercise the real dxgiCapturer.captureCurrentFrame, not a fake. The
// live ones need an interactive desktop and skip where GDI has nothing to
// capture; remote/desktop is excluded from the Windows CI job (#2523), so run
// them by hand on a signed-in Windows host (ideally one with two monitors):
//
//	CGO_ENABLED=0 go test ./internal/remote/desktop/ -run 'DXGIOneShot' -v

// Removing or renaming the DXGI fallback must break the build, not silently
// drop CaptureOneShot back to "no frame".
var _ oneShotFallbackCapturer = (*dxgiCapturer)(nil)

func primaryMonitorHandle() uintptr {
	h, _, _ := procMonitorFromPoint.Call(0, monitorDefaultToPrimary)
	return h
}

// liveMonitorsOrSkip returns every monitor this session can see, or skips
// when GDI has no capturable desktop.
func liveMonitorsOrSkip(t *testing.T) []probeMonitor {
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
	captureImagePool.Put(img)
	mons, err := enumerateMonitors()
	if err != nil || len(mons) == 0 {
		t.Fatalf("enumerateMonitors: %v (%d monitors)", err, len(mons))
	}
	return mons
}

func monitorCapturer(m probeMonitor) *dxgiCapturer {
	r := image.Rect(int(m.Left), int(m.Top), int(m.Right), int(m.Bottom))
	w, h := AlignEven(r.Dx(), r.Dy())
	return &dxgiCapturer{width: w, height: h, outputMonitor: m.Handle, outputRect: r}
}

func TestDXGIOneShotFallbackDeclinesWhenNotApplicable(t *testing.T) {
	mons := liveMonitorsOrSkip(t)
	onGDI := &gdiCapturer{}
	defer onGDI.Close()
	good := monitorCapturer(mons[0])
	r := good.outputRect
	shifted := r.Add(image.Pt(r.Dx()+7, 0)) // same size, not where the monitor is
	cases := []struct {
		name string
		c    *dxgiCapturer
	}{
		{"output monitor unknown", &dxgiCapturer{width: good.width, height: good.height, outputRect: r}},
		{"output rect unknown", &dxgiCapturer{width: good.width, height: good.height, outputMonitor: good.outputMonitor}},
		{"monitor no longer valid", &dxgiCapturer{width: good.width, height: good.height, outputMonitor: ^uintptr(0), outputRect: r}},
		{"monitor has moved", &dxgiCapturer{width: good.width, height: good.height, outputMonitor: good.outputMonitor, outputRect: shifted}},
		{"bounds are not the output's size", &dxgiCapturer{width: good.width + 2, height: good.height, outputMonitor: good.outputMonitor, outputRect: r}},
		{"unknown width", &dxgiCapturer{height: good.height, outputMonitor: good.outputMonitor, outputRect: r}},
		{"unknown height", &dxgiCapturer{width: good.width, outputMonitor: good.outputMonitor, outputRect: r}},
		{"already on GDI", &dxgiCapturer{width: good.width, height: good.height, outputMonitor: good.outputMonitor, outputRect: r, gdiFallback: onGDI}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			img, err := tc.c.captureCurrentFrame()
			if img != nil {
				captureImagePool.Put(img)
			}
			if img != nil || err != nil {
				t.Fatalf("captureCurrentFrame() = (%v, %v), want (nil, nil)", img != nil, err)
			}
		})
	}
}

// Every monitor, primary or not, gets a frame of exactly its own size. On a
// multi-monitor host the non-primary case is the one that used to be refused.
func TestDXGIOneShotFallbackReturnsEachMonitorFrame(t *testing.T) {
	primary := primaryMonitorHandle()
	for _, m := range liveMonitorsOrSkip(t) {
		c := monitorCapturer(m)
		t.Run(m.Device, func(t *testing.T) {
			t.Logf("monitor %s rect %v primary=%v", m.Device, c.outputRect, m.Handle == primary)
			img, err := c.captureCurrentFrame()
			if err != nil {
				t.Fatalf("captureCurrentFrame: %v", err)
			}
			if img == nil {
				t.Fatal("captureCurrentFrame returned no frame on a host where GDI captures")
			}
			defer captureImagePool.Put(img)
			if img.Rect.Dx() != c.width || img.Rect.Dy() != c.height {
				t.Fatalf("frame is %dx%d, want %dx%d", img.Rect.Dx(), img.Rect.Dy(), c.width, c.height)
			}
		})
	}
}

// recordingCapturer passes everything to the real DXGI capturer and records
// what the one-shot path did, so the end-to-end test can prove the fallback
// produced the frame rather than an active desktop handing DXGI a change.
type recordingCapturer struct {
	*dxgiCapturer
	events []string
}

func (r *recordingCapturer) Capture() (*image.RGBA, error) {
	img, err := r.dxgiCapturer.Capture()
	switch {
	case err != nil:
		r.events = append(r.events, "capture-error")
	case img == nil:
		r.events = append(r.events, "capture-empty")
	default:
		r.events = append(r.events, "capture-frame")
	}
	return img, err
}

func (r *recordingCapturer) captureCurrentFrame() (*image.RGBA, error) {
	img, err := r.dxgiCapturer.captureCurrentFrame()
	if img != nil && err == nil {
		r.events = append(r.events, "fallback-frame")
	} else {
		r.events = append(r.events, "fallback-none")
	}
	return img, err
}

// End to end through the production constructor and the one-shot entry point,
// called exactly as the AI tools call it: once, on a fresh capturer. The test
// needs DXGI's first read to come back empty (an idle desktop), then asserts
// the frame came from the fallback at the capturer's own bounds. An active
// desktop retries on a fresh capturer and skips if it never goes idle, so a
// pass always means the fallback ran.
func TestDXGIOneShotEndToEndOnIdleDesktop(t *testing.T) {
	liveMonitorsOrSkip(t)

	const tries = 5
	for try := 1; try <= tries; try++ {
		capturer, err := NewScreenCapturer(DefaultConfig())
		if err != nil {
			t.Fatalf("NewScreenCapturer: %v", err)
		}
		dc, ok := capturer.(*dxgiCapturer)
		if !ok {
			capturer.Close()
			t.Fatalf("NewScreenCapturer returned %T, want *dxgiCapturer", capturer)
		}
		dc.mu.Lock()
		onGDI, outputMonitor, outputRect := dc.gdiFallback != nil, dc.outputMonitor, dc.outputRect
		dc.mu.Unlock()
		if onGDI {
			capturer.Close()
			t.Skip("DXGI unavailable on this host (capturer is on its GDI fallback)")
		}
		if outputMonitor == 0 || outputRect.Empty() {
			capturer.Close()
			t.Fatalf("DXGI output monitor/rect not recorded at init (%#x, %v)", outputMonitor, outputRect)
		}

		rec := &recordingCapturer{dxgiCapturer: dc}
		// No warm-up Capture: the AI tools call CaptureOneShot on a fresh
		// capturer, and a warm-up would let DXGI's second acquire hide the bug.
		img, err := CaptureOneShot(rec)
		if len(rec.events) > 0 && rec.events[0] == "capture-frame" {
			if img != nil {
				captureImagePool.Put(img)
			}
			capturer.Close()
			t.Logf("try %d: desktop not idle (DXGI had a frame); retrying", try)
			continue
		}
		if err != nil {
			capturer.Close()
			t.Fatalf("CaptureOneShot: %v (events %v)", err, rec.events)
		}
		if got := rec.events; len(got) != 2 || got[0] != "capture-empty" || got[1] != "fallback-frame" {
			if img != nil {
				captureImagePool.Put(img)
			}
			capturer.Close()
			t.Fatalf("events = %v, want [capture-empty fallback-frame]", got)
		}
		w, h, err := capturer.GetScreenBounds()
		if err != nil {
			captureImagePool.Put(img)
			capturer.Close()
			t.Fatalf("GetScreenBounds: %v", err)
		}
		if img.Rect.Dx() != w || img.Rect.Dy() != h {
			captureImagePool.Put(img)
			capturer.Close()
			t.Fatalf("frame is %dx%d, want capturer bounds %dx%d", img.Rect.Dx(), img.Rect.Dy(), w, h)
		}
		t.Logf("try %d: idle first read, fallback frame %dx%d from output %v (primary=%v)",
			try, w, h, outputRect, outputMonitor == primaryMonitorHandle())
		captureImagePool.Put(img)
		capturer.Close()
		return
	}
	t.Skipf("desktop was never idle in %d tries; the fallback was not exercised", tries)
}

// The fallback must return the same output's pixels DXGI would, not just a
// frame of the right size: on a multi-monitor host a wrong source origin would
// hand back another monitor's picture at the same size. For each DXGI output,
// get a real DXGI frame (repeated reads on a fresh duplication produce one)
// and the fallback frame from the same capturer. Each fallback frame must
// agree with its own output's DXGI frame on most pixels, and better than with
// any other output's DXGI frame of the same size. Content moves between the
// two reads on a live desktop, so the floor is loose; the comparison between
// outputs is what pins the source region.
func TestDXGIOneShotFallbackMatchesDXGIPixels(t *testing.T) {
	liveMonitorsOrSkip(t)
	mons, err := ListMonitors()
	if err != nil {
		t.Fatalf("ListMonitors: %v", err)
	}
	type shot struct {
		name      string
		rect      image.Rectangle
		dxgi, gdi *image.RGBA
	}
	var shots []shot
	defer func() {
		for _, s := range shots {
			captureImagePool.Put(s.dxgi)
			captureImagePool.Put(s.gdi)
		}
	}()
	for _, m := range mons {
		cfg := DefaultConfig()
		cfg.DisplayIndex = m.Index
		capturer, err := NewScreenCapturer(cfg)
		if err != nil {
			t.Fatalf("NewScreenCapturer(display %d): %v", m.Index, err)
		}
		dc, ok := capturer.(*dxgiCapturer)
		if !ok || dc.gdiFallback != nil {
			capturer.Close()
			t.Logf("display %d: DXGI unavailable, skipped", m.Index)
			continue
		}
		var dxgiImg *image.RGBA
		for i := 0; i < 20 && dxgiImg == nil; i++ {
			if dxgiImg, err = capturer.Capture(); err != nil {
				capturer.Close()
				t.Fatalf("display %d DXGI Capture: %v", m.Index, err)
			}
		}
		if dxgiImg == nil {
			// This is the idle-desktop case the fallback exists for. There
			// is no DXGI frame to compare pixels against, but the fallback
			// must still answer with a frame of the DXGI capturer's size.
			w, h, rot := dc.width, dc.height, dc.rotation
			gdiImg, err := dc.captureCurrentFrame()
			capturer.Close()
			if err != nil || gdiImg == nil {
				t.Fatalf("display %d (rotation %d): DXGI produced no frame in 20 reads and captureCurrentFrame = (%v, %v)",
					m.Index, rot, gdiImg != nil, err)
			}
			got := gdiImg.Bounds()
			captureImagePool.Put(gdiImg)
			if got.Dx() != w || got.Dy() != h {
				t.Fatalf("display %d (rotation %d): fallback frame %dx%d, DXGI capturer %dx%d", m.Index, rot, got.Dx(), got.Dy(), w, h)
			}
			t.Logf("display %d (rotation %d): DXGI produced no frame in 20 reads; fallback returned %dx%d, pixels not compared", m.Index, rot, w, h)
			continue
		}
		// Rotation needs no handling in the fallback: GDI and DXGI both
		// report the rotated (desktop) mode, and only the surface from
		// AcquireNextFrame stays un-rotated (Microsoft Learn, "Desktop
		// Duplication API", Rotating the desktop image). Log it so a run
		// shows which geometries were actually covered.
		t.Logf("display %d: rotation %d", m.Index, dc.rotation)
		// DXGI Capture hands back BGRA; compare in RGBA like the fallback.
		dxgiImg = normalizeOneShotFrame(capturer, dxgiImg)
		gdiImg, err := dc.captureCurrentFrame()
		rect := dc.outputRect
		capturer.Close()
		if err != nil || gdiImg == nil {
			captureImagePool.Put(dxgiImg)
			t.Fatalf("display %d captureCurrentFrame = (%v, %v)", m.Index, gdiImg != nil, err)
		}
		if gdiImg.Rect != dxgiImg.Rect {
			captureImagePool.Put(dxgiImg)
			captureImagePool.Put(gdiImg)
			t.Fatalf("display %d fallback frame %v, DXGI frame %v", m.Index, gdiImg.Rect, dxgiImg.Rect)
		}
		shots = append(shots, shot{name: m.Name, rect: rect, dxgi: dxgiImg, gdi: gdiImg})
	}
	if len(shots) == 0 {
		t.Skip("no DXGI output produced a frame")
	}
	for i, s := range shots {
		exact, own := pixelAgreement(s.gdi, s.dxgi)
		t.Logf("%s %v: own output %.4f identical, %.4f within %d", s.name, s.rect, exact, own, pixelTolerance)
		if own < 0.75 {
			t.Errorf("%s: fallback frame matches its own output's DXGI frame on only %.4f of pixels", s.name, own)
		}
		for j, o := range shots {
			if j == i || o.dxgi.Rect != s.gdi.Rect {
				continue
			}
			_, other := pixelAgreement(s.gdi, o.dxgi)
			t.Logf("%s vs %s DXGI frame: %.4f within %d", s.name, o.name, other, pixelTolerance)
			if other >= own {
				t.Errorf("%s: fallback frame matches %s (%.4f) at least as well as its own output (%.4f); wrong source region?",
					s.name, o.name, other, own)
			}
		}
	}
}

const pixelTolerance = 16

// pixelAgreement returns the fraction of pixels whose RGB are identical, and
// the fraction within pixelTolerance on every channel.
func pixelAgreement(a, b *image.RGBA) (exact, close float64) {
	n := len(a.Pix) / 4
	if n == 0 || len(b.Pix) != len(a.Pix) {
		return 0, 0
	}
	var e, c int
	for p := 0; p < n; p++ {
		o := p * 4
		same, near := true, true
		for k := 0; k < 3; k++ {
			d := int(a.Pix[o+k]) - int(b.Pix[o+k])
			if d != 0 {
				same = false
			}
			if d > pixelTolerance || d < -pixelTolerance {
				near = false
			}
		}
		if same {
			e++
		}
		if near {
			c++
		}
	}
	return float64(e) / float64(n), float64(c) / float64(n)
}
