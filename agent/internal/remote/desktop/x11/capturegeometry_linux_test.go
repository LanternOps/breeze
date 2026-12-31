//go:build linux

package x11

import (
	"errors"
	"image"
	"testing"
	"time"
)

type fakeGeometry struct {
	w, h   int
	geoms  []MonitorGeom
	rootEr error
	monEr  error
}

func (f *fakeGeometry) rootSize() (int, int, error)      { return f.w, f.h, f.rootEr }
func (f *fakeGeometry) monitors() ([]MonitorGeom, error) { return f.geoms, f.monEr }

// #13052: a capturer for one monitor of a multi-monitor desktop must grab only
// that monitor, not the whole root window.
func TestMonitorCaptureRect(t *testing.T) {
	twoScreens := []MonitorGeom{
		{X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true},
		{X: 1920, Y: 0, Width: 1280, Height: 1024},
	}
	tests := []struct {
		name  string
		geoms []MonitorGeom
		index int
		want  image.Rectangle
	}{
		{"first of two", twoScreens, 0, image.Rect(0, 0, 1920, 1080)},
		{"second of two", twoScreens, 1, image.Rect(1920, 0, 3200, 1024)},
		{"single monitor uses full root", []MonitorGeom{{Width: 3200, Height: 1080}}, 0, image.Rectangle{}},
		{"unknown index uses full root", twoScreens, 5, image.Rectangle{}},
		{"negative index uses full root", twoScreens, -1, image.Rectangle{}},
		{"monitor past root edge uses full root", []MonitorGeom{{Width: 1920, Height: 1080}, {X: 3000, Width: 1920, Height: 1080}}, 1, image.Rectangle{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := monitorCaptureRect(tt.geoms, tt.index, 3200, 1080); got != tt.want {
				t.Fatalf("monitorCaptureRect = %v, want %v", got, tt.want)
			}
		})
	}
}

// The selected monitor's rectangle follows RandR changes mid-session, and an
// unplugged monitor falls back to the whole root.
func TestCaptureGeometryFollowsRandR(t *testing.T) {
	src := &fakeGeometry{w: 3200, h: 1080, geoms: []MonitorGeom{
		{Width: 1920, Height: 1080},
		{X: 1920, Width: 1280, Height: 1024},
	}}
	g := captureGeometry{rootW: 3200, rootH: 1080, monitor: 1}
	t0 := time.Unix(1000, 0)
	step := func(name string, at time.Time, force, wantRoot, wantChanged bool, want image.Rectangle) {
		t.Helper()
		rootChanged, changed := g.refresh(src, at, force)
		if rootChanged != wantRoot || changed != wantChanged || g.frame() != want {
			t.Fatalf("%s: refresh = (%v, %v) frame %v, want (%v, %v) %v",
				name, rootChanged, changed, g.frame(), wantRoot, wantChanged, want)
		}
	}

	step("initial", t0, true, false, true, image.Rect(1920, 0, 3200, 1024))

	// Second monitor switches to 1600x900; the root grows to match.
	src.w, src.geoms[1].Width, src.geoms[1].Height = 3520, 1600, 900
	step("inside the interval", t0.Add(rootGeometryCheckEvery/2), false, false, false, image.Rect(1920, 0, 3200, 1024))
	step("mode change", t0.Add(rootGeometryCheckEvery), false, true, true, image.Rect(1920, 0, 3520, 900))

	// Monitors swap places at the same root size.
	at := t0.Add(2 * rootGeometryCheckEvery)
	src.geoms = []MonitorGeom{{X: 1600, Width: 1920, Height: 1080}, {Width: 1600, Height: 900}}
	step("layout change", at, false, false, true, image.Rect(0, 0, 1600, 900))

	// A failed monitor query keeps the rectangle.
	src.monEr = errors.New("randr")
	step("query fails", at.Add(rootGeometryCheckEvery), false, false, false, image.Rect(0, 0, 1600, 900))
	src.monEr = nil

	// The selected monitor is unplugged: the root shrinks to the survivor and
	// the grab (forced by the failed capture) falls back to the whole root.
	src.w, src.h, src.geoms = 1920, 1080, []MonitorGeom{{Width: 1920, Height: 1080}}
	step("unplug", at.Add(rootGeometryCheckEvery+time.Millisecond), true, true, true, image.Rect(0, 0, 1920, 1080))

	// Plugged back in: the grab returns to that monitor.
	src.w, src.geoms = 3520, []MonitorGeom{{Width: 1920, Height: 1080}, {X: 1920, Width: 1600, Height: 900}}
	step("replug", at.Add(3*rootGeometryCheckEvery), false, true, true, image.Rect(1920, 0, 3520, 900))
}

// A whole-root capture follows the root size.
func TestCaptureGeometryWholeRoot(t *testing.T) {
	src := &fakeGeometry{w: 2560, h: 1440}
	g := captureGeometry{rootW: 1920, rootH: 1080, monitor: -1}
	rootChanged, changed := g.refresh(src, time.Unix(1000, 0), false)
	if !rootChanged || !changed || g.frame() != image.Rect(0, 0, 2560, 1440) {
		t.Fatalf("refresh = (%v, %v) frame %v", rootChanged, changed, g.frame())
	}
}

// Two same-size monitors swapping places move the grab without changing its
// size; the origin is what tells the session to re-apply the input offset.
func TestCaptureGeometrySameSizeSwapMovesOrigin(t *testing.T) {
	src := &fakeGeometry{w: 3840, h: 1080, geoms: []MonitorGeom{
		{Width: 1920, Height: 1080},
		{X: 1920, Width: 1920, Height: 1080},
	}}
	g := captureGeometry{rootW: 3840, rootH: 1080, monitor: 1}
	t0 := time.Unix(1000, 0)
	g.refresh(src, t0, true)
	if got := g.frame().Min; got != image.Pt(1920, 0) {
		t.Fatalf("initial origin = %v, want (1920,0)", got)
	}

	src.geoms = []MonitorGeom{{X: 1920, Width: 1920, Height: 1080}, {Width: 1920, Height: 1080}}
	rootChanged, changed := g.refresh(src, t0.Add(rootGeometryCheckEvery), false)
	f := g.frame()
	if rootChanged || !changed || f.Dx() != 1920 || f.Dy() != 1080 || f.Min != image.Pt(0, 0) {
		t.Fatalf("swap: refresh = (%v, %v) frame %v, want (false, true) 1920x1080 at (0,0)", rootChanged, changed, f)
	}
}
