package tools

import (
	"image"
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// offsetInput records where pointer events land, adding the display offset as
// the Linux handler does.
type offsetInput struct {
	desktop.InputHandler
	off    image.Point
	landed []image.Point
}

func (f *offsetInput) SetDisplayOffset(x, y int) { f.off = image.Pt(x, y) }
func (f *offsetInput) land(x, y int) error {
	f.landed = append(f.landed, image.Pt(x, y).Add(f.off))
	return nil
}
func (f *offsetInput) SendMouseClick(x, y int, _ string) error { return f.land(x, y) }
func (f *offsetInput) SendMouseMove(x, y int) error            { return f.land(x, y) }
func (f *offsetInput) SendMouseScroll(x, y, _ int) error       { return f.land(x, y) }

// #13052: coordinates are relative to the selected monitor's screenshot.
func TestComputerActionAddsSelectedMonitorOrigin(t *testing.T) {
	prevInput, prevOrigin := newInputHandler, screenOrigin
	t.Cleanup(func() { newInputHandler, screenOrigin = prevInput, prevOrigin })
	stubFrameSizes(t, fixedSize(1280, 800), fixedSize(1280, 800))
	screenOrigin = func(monitor int) (int, int) { return monitor * 1280, 0 }

	for monitor, want := range []image.Point{{X: 640, Y: 400}, {X: 1920, Y: 400}} {
		for _, action := range []string{"left_click", "right_click", "double_click", "mouse_move", "scroll"} {
			in := &offsetInput{}
			newInputHandler = func(string) desktop.InputHandler { return in }
			res := ComputerAction(map[string]any{
				"action": action, "x": 640, "y": 400,
				"monitor": monitor, "captureAfter": false,
			})
			if res.Status != "completed" {
				t.Fatalf("%s: %+v", action, res)
			}
			if len(in.landed) == 0 || slices.ContainsFunc(in.landed, func(p image.Point) bool { return p != want }) {
				t.Errorf("%s on monitor %d landed at %v, want %v", action, monitor, in.landed, want)
			}
		}
	}
}
