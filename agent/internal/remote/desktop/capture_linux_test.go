//go:build linux

package desktop

import (
	"image"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

func TestLinuxCapturerImplementsInterfaces(t *testing.T) {
	var c ScreenCapturer = &linuxCapturer{}
	if _, ok := c.(BGRAProvider); !ok {
		t.Error("linuxCapturer must implement BGRAProvider")
	}
	if _, ok := c.(CursorProvider); !ok {
		t.Error("linuxCapturer must implement CursorProvider")
	}
	if _, ok := c.(CursorShapeProvider); !ok {
		t.Error("linuxCapturer must implement CursorShapeProvider")
	}
}

func TestLinuxCapturerCaptureIfDisplay(t *testing.T) {
	if _, err := x11.SelectX11Target(); err != nil {
		t.Skipf("no X display: %v", err)
	}
	cap, err := newPlatformCapturer(DefaultConfig())
	if err != nil {
		t.Skipf("cannot create capturer: %v", err)
	}
	defer func() { _ = cap.Close() }()
	img, err := cap.Capture()
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	if img.Bounds().Dx() == 0 {
		t.Fatal("zero-width frame")
	}
	if bgra, ok := cap.(BGRAProvider); !ok || !bgra.IsBGRA() {
		t.Fatal("linux capturer should report BGRA")
	}
}

// #13052: a capturer for one monitor of a multi-monitor desktop must grab only
// that monitor, not the whole root window.
func TestMonitorCaptureRect(t *testing.T) {
	twoScreens := []x11.MonitorGeom{
		{X: 0, Y: 0, Width: 1920, Height: 1080, Primary: true},
		{X: 1920, Y: 0, Width: 1280, Height: 1024},
	}
	tests := []struct {
		name  string
		geoms []x11.MonitorGeom
		index int
		want  image.Rectangle
	}{
		{"first of two", twoScreens, 0, image.Rect(0, 0, 1920, 1080)},
		{"second of two", twoScreens, 1, image.Rect(1920, 0, 3200, 1024)},
		{"single monitor uses full root", []x11.MonitorGeom{{Width: 3200, Height: 1080}}, 0, image.Rectangle{}},
		{"unknown index uses full root", twoScreens, 5, image.Rectangle{}},
		{"negative index uses full root", twoScreens, -1, image.Rectangle{}},
		{"monitor past root edge uses full root", []x11.MonitorGeom{{Width: 1920, Height: 1080}, {X: 3000, Width: 1920, Height: 1080}}, 1, image.Rectangle{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := monitorCaptureRect(tt.geoms, tt.index, 3200, 1080); got != tt.want {
				t.Fatalf("monitorCaptureRect = %v, want %v", got, tt.want)
			}
		})
	}
}
