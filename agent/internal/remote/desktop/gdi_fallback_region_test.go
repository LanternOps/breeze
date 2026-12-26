package desktop

import (
	"errors"
	"image"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The GDI fallback captures the selected display on the normal desktop, and
// picture and input always refer to the same display (#15082). The Windows
// calls are thin; the rules are tested here, on every platform.

func TestGDIFallbackRegion(t *testing.T) {
	monitors := []MonitorInfo{
		{Index: 0, Width: 1920, Height: 1080, IsPrimary: true},
		{Index: 1, X: 1920, Y: 40, Width: 1280, Height: 1024},
		{Index: 2, X: -1513, Y: -200, Width: 1513, Height: 949},
		{Index: 4, X: 3200, Y: 0},
	}
	list := func() ([]MonitorInfo, error) { return monitors, nil }
	cases := []struct {
		name    string
		secure  bool
		index   int
		list    func() ([]MonitorInfo, error)
		want    image.Rectangle
		wantErr bool
	}{
		{name: "primary keeps the primary-screen capture", index: 0, list: list},
		{name: "second display", index: 1, list: list, want: image.Rect(1920, 40, 3200, 1064)},
		{name: "negative origin, odd size rounded down to even", index: 2, list: list, want: image.Rect(-1513, -200, -1, 748)},
		{name: "unplugged display", index: 3, list: list, wantErr: true},
		{name: "display without a size", index: 4, list: list, wantErr: true},
		{name: "lookup failure", index: 1, wantErr: true,
			list: func() ([]MonitorInfo, error) { return nil, errors.New("no adapter") }},
		{name: "secure desktop never looks the display up", secure: true, index: 1,
			list: func() ([]MonitorInfo, error) { t.Error("display list read on a secure desktop"); return monitors, nil }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := gdiFallbackRegion(tc.secure, tc.index, tc.list)
			if got != tc.want || (err != nil) != tc.wantErr {
				t.Fatalf("region = %v, err = %v; want %v, error %v", got, err, tc.want, tc.wantErr)
			}
			// Main display, whatever the reason: the origin is 0,0 too.
			if got.Empty() && got.Min != (image.Point{}) {
				t.Fatalf("empty region with origin %v", got.Min)
			}
		})
	}
}

func TestPictureOriginMoved(t *testing.T) {
	var p pictureOrigin
	a, b := image.Pt(1920, 0), image.Pt(-1920, 0)
	for i, step := range []struct {
		at   image.Point
		want bool
	}{{a, false}, {a, false}, {b, true}, {b, false}, {image.Point{}, true}, {b, true}} {
		if got := p.moved(step.at); got != step.want {
			t.Fatalf("step %d to %v: moved = %v, want %v", i, step.at, got, step.want)
		}
	}
}

// Every GDI capturer but the one-shot's own is built by the one helper that
// applies gdiFallbackRegion, so no path can go back to an undecided region.
func TestEveryGDIFallbackIsBuiltByTheHelper(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	built := map[string]int{}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if n := strings.Count(string(src), "gdiCapturer{"); n > 0 {
			built[f] = n
		}
	}
	if len(built) != 2 || built["dxgi_desktop_windows.go"] != 1 || built["oneshot_windows.go"] != 1 {
		t.Fatalf("gdiCapturer literals = %v, want newGDIFallbackLocked and the one-shot only", built)
	}
}

// gdiFallbackModel models dxgiCapturer: while on the fallback, its frames
// come from region (empty: the main display, 1920x1080).
type gdiFallbackModel struct {
	resizingCapturer
	region   image.Rectangle
	fallback bool
	secure   bool
	switched bool
}

func (c *gdiFallbackModel) GDIFallbackOrigin() (image.Point, bool) {
	return c.region.Min, c.fallback
}
func (c *gdiFallbackModel) OnSecureDesktop() bool { return c.secure }
func (c *gdiFallbackModel) ConsumeDesktopSwitch() bool {
	was := c.switched
	c.switched = false
	return was
}

func (c *gdiFallbackModel) setRegion(r image.Rectangle) {
	c.fallback, c.region = true, r
	if r.Empty() {
		c.setSize(1920, 1080)
	} else {
		c.setSize(r.Dx(), r.Dy())
	}
}

type offsetRecorder struct {
	workerRecorder
	at atomic.Pointer[image.Point]
}

func (h *offsetRecorder) SetDisplayOffset(x, y int) { h.at.Store(&image.Point{X: x, Y: y}) }

// fallbackSession is a session on display 1, whose origin the monitor list
// puts at 1920,0, streaming from cap with that offset applied.
func fallbackSession(t *testing.T, cap *gdiFallbackModel) (*Session, func(want image.Point), func() []map[string]any) {
	t.Helper()
	announced := recordAnnouncements(t)
	prev := applySessionDisplayOffset
	applySessionDisplayOffset = func(h InputHandler, _ int, x, y *atomic.Int32) {
		h.SetDisplayOffset(1920, 0)
		x.Store(1920)
		y.Store(0)
	}
	t.Cleanup(func() { applySessionDisplayOffset = prev })

	s, _, _, _ := newGeometryTestSession(t, 1920, 1080, "openh264")
	inner := &offsetRecorder{}
	si := NewSafeInput(inner, "fallback")
	t.Cleanup(si.Close)
	s.inputHandler = si
	s.capturer = cap
	s.displayIndex = 1
	s.adoptCaptureSize(cap, 1920, 1080)
	applySessionDisplayOffset(si, 1, &s.cursorOffsetX, &s.cursorOffsetY)
	return s, func(want image.Point) {
		t.Helper()
		cursor := image.Pt(int(s.cursorOffsetX.Load()), int(s.cursorOffsetY.Load()))
		if input := *inner.at.Load(); input != want || cursor != want {
			t.Fatalf("picture at %v, input offset %v, cursor offset %v", want, input, cursor)
		}
	}, announced
}

const frameTime = 16 * time.Millisecond

func TestFallbackInputFollowsTheCapturedDisplay(t *testing.T) {
	cap := &gdiFallbackModel{resizingCapturer: resizingCapturer{w: 1920, h: 1080, static: true}}
	s, assertOffset, announced := fallbackSession(t, cap)

	steps := []struct {
		name   string
		region image.Rectangle
		moved  bool
	}{
		// DXGI fails without a desktop switch: same display, nothing to redo.
		{"DXGI to fallback on the same display", image.Rect(1920, 0, 3840, 1080), false},
		// The screen is static: an identical picture must not hide the move.
		{"display moved, same size and pixels", image.Rect(-1920, 0, 0, 1080), true},
		{"display changed resolution and origin", image.Rect(-1280, -24, 0, 1000), true},
		{"display unplugged", image.Rectangle{}, true},
		{"display plugged back in", image.Rect(1920, 0, 3840, 1080), true},
		{"unplugged, main display has the same size", image.Rectangle{}, true},
	}
	for _, step := range steps {
		cap.setRegion(step.region)
		before := len(announced())
		// The same bytes at every step, so only geometry differs.
		s.captureAndSendFrame(frameTime)
		s.captureAndSendFrame(frameTime)
		t.Log(step.name)
		assertOffset(step.region.Min)
		if got := len(announced()) - before; (got == 1) != step.moved || got > 1 {
			t.Fatalf("%s: %d transitions, moved %v", step.name, got, step.moved)
		}
	}
}

// A monitor switch while the fallback is active: the first frame of the new
// capturer is only adopted, so a region decided after the switch set the
// offset must still move it.
func TestDisplaySwitchOntoFallbackAlignsInput(t *testing.T) {
	old := &gdiFallbackModel{resizingCapturer: resizingCapturer{w: 1920, h: 1080}}
	s, assertOffset, _ := fallbackSession(t, old)

	next := &gdiFallbackModel{}
	next.setRegion(image.Rectangle{}) // the constructor's fallback
	s.mu.Lock()
	s.capturer = next
	s.mu.Unlock()
	s.applyInputOffset(next, 1)
	assertOffset(image.Point{})

	next.setRegion(image.Rect(1920, 0, 3200, 1024)) // decided on the first capture
	s.captureAndSendFrame(frameTime)
	assertOffset(image.Pt(1920, 0))
}

// Secure to normal desktop while DXGI still fails.
func TestSecureToNormalOnFallbackAlignsInput(t *testing.T) {
	cases := []struct {
		region       image.Rectangle
		captureFirst bool // the frame that saw the change comes before its handling
	}{
		{image.Rect(-1920, 0, 0, 1080), true},
		{image.Rect(-1920, 0, 0, 1080), false},
		{image.Rectangle{}, true},
		{image.Rectangle{}, false},
	}
	for _, tc := range cases {
		region := tc.region
		cap := &gdiFallbackModel{secure: true}
		cap.setRegion(image.Rectangle{})
		s, assertOffset, announced := fallbackSession(t, cap)
		s.applyInputOffset(cap, 1)
		s.captureAndSendFrame(frameTime)
		assertOffset(image.Point{})
		if n := len(announced()); n != 0 {
			t.Fatalf("a secure desktop ran %d extra transitions", n)
		}

		cap.setRegion(region)
		cap.secure, cap.switched = false, true
		if tc.captureFirst {
			s.captureAndSendFrame(frameTime)
			assertOffset(region.Min)
		}
		s.handleDesktopSwitch()
		assertOffset(region.Min)
		s.captureAndSendFrame(frameTime)
		assertOffset(region.Min)
	}
}

// DXGI in use: the offset still comes from the monitor list.
func TestDXGIKeepsTheMonitorListOffset(t *testing.T) {
	cap := &gdiFallbackModel{resizingCapturer: resizingCapturer{w: 1920, h: 1080}}
	s, assertOffset, announced := fallbackSession(t, cap)
	s.captureAndSendFrame(frameTime)
	s.applyInputOffset(cap, 1)
	assertOffset(image.Pt(1920, 0))
	if n := len(announced()); n != 0 {
		t.Fatalf("DXGI ran %d transitions", n)
	}
}

// A view-only session has no offset to correct and must not run a transition
// per frame.
func TestFallbackWithoutInputHandlerRunsNoTransition(t *testing.T) {
	cap := &gdiFallbackModel{}
	s, _, announced := fallbackSession(t, cap)
	s.inputHandler = nil
	s.cursorOffsetX.Store(0)
	cap.setRegion(image.Rect(1920, 0, 3840, 1080))
	s.captureAndSendFrame(frameTime)
	if n := len(announced()); n != 0 {
		t.Fatalf("view-only session ran %d transitions", n)
	}
}

// The WebSocket stream has no geometry transitions: it moves the input offset
// with each captured frame, and back once DXGI returns.
func TestWsStreamInputFollowsTheFallback(t *testing.T) {
	cap := &gdiFallbackModel{}
	inner := &offsetRecorder{}
	s := newWsStreamSession("ws", cap, inner, func(string, []byte) error { return nil }, DefaultStreamConfig())
	for _, region := range []image.Rectangle{image.Rect(-64, 0, 0, 48), image.Rect(64, 0, 128, 48), {}} {
		cap.setRegion(region)
		s.captureAndSend()
		if got := inner.at.Load(); got == nil || *got != region.Min {
			t.Fatalf("input offset %v, picture at %v", got, region.Min)
		}
	}
	cap.setRegion(image.Rect(64, 0, 128, 48))
	s.captureAndSend()
	cap.fallback = false
	s.captureAndSend()
	if got := *inner.at.Load(); got != (image.Point{}) {
		t.Fatalf("input offset %v after leaving the fallback", got)
	}
}
