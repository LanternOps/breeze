package tools

import (
	"errors"
	"image"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// windowsInput records calls the way WindowsInputHandler treats them: the
// Send* methods take virtual-screen coordinates and ignore the display offset,
// which that handler adds only in HandleEvent.
type windowsInput struct {
	desktop.InputHandler
	landed []image.Point
	keys   []string
	typed  string
}

func (f *windowsInput) SetDisplayOffset(int, int) {}
func (f *windowsInput) land(x, y int) error {
	f.landed = append(f.landed, image.Pt(x, y))
	return nil
}
func (f *windowsInput) SendMouseClick(x, y int, _ string) error { return f.land(x, y) }
func (f *windowsInput) SendMouseMove(x, y int) error            { return f.land(x, y) }
func (f *windowsInput) SendMouseScroll(x, y, _ int) error       { return f.land(x, y) }
func (f *windowsInput) SendKeyPress(key string, _ []string) error {
	f.keys = append(f.keys, key)
	return nil
}
func (f *windowsInput) TypeText(text string) error { f.typed += text; return nil }

var pointerActionNames = []string{"left_click", "right_click", "middle_click", "double_click", "mouse_move", "scroll"}

func runAs(t *testing.T, goos string, origin func(int) (int, int, error), payload map[string]any) (*windowsInput, CommandResult) {
	t.Helper()
	return runOnDesktop(t, goos, false, origin, payload)
}

func runOnDesktop(t *testing.T, goos string, secure bool, origin func(int) (int, int, error), payload map[string]any) (*windowsInput, CommandResult) {
	t.Helper()
	stubFrameSizes(t, fixedSize(1920, 1080), fixedSize(1920, 1080))
	return runWithFrameSizes(t, goos, secure, origin, payload)
}

type frameSize func(monitor int) (int, int, error)

func fixedSize(w, h int) frameSize {
	return func(int) (int, int, error) { return w, h, nil }
}

func unreadableSize(int) (int, int, error) { return 0, 0, errors.New("no size") }

// stubFrameSizes replaces the display sizes, so no test reads the real screen.
func stubFrameSizes(t *testing.T, display, primary frameSize) {
	t.Helper()
	prevSize, prevPrimary := captureSize, primaryCaptureSize
	t.Cleanup(func() { captureSize, primaryCaptureSize = prevSize, prevPrimary })
	captureSize = display
	primaryCaptureSize = func() (int, int, error) { return primary(0) }
}

// runWithFrameSizes is runOnDesktop after the test's own stubFrameSizes.
func runWithFrameSizes(t *testing.T, goos string, secure bool, origin func(int) (int, int, error), payload map[string]any) (*windowsInput, CommandResult) {
	t.Helper()
	prevInput, prevOrigin, prevSecure, prevOS := newInputHandler, findScreenOrigin, onSecureDesktop, inputOS
	defer func() {
		newInputHandler, findScreenOrigin, onSecureDesktop, inputOS = prevInput, prevOrigin, prevSecure, prevOS
	}()
	onSecureDesktop = func() bool { return secure }
	in := &windowsInput{}
	newInputHandler = func(string) desktop.InputHandler { return in }
	findScreenOrigin, inputOS = origin, goos
	payload["captureAfter"] = false
	return in, ComputerAction(payload)
}

// #15100: x and y are relative to the screenshot of the selected display.
func TestComputerActionOnWindowsLandsOnTheSelectedDisplay(t *testing.T) {
	origins := []image.Point{{}, {X: 1920, Y: 200}, {X: -2560, Y: -300}}
	origin := func(monitor int) (int, int, error) { return origins[monitor].X, origins[monitor].Y, nil }

	for monitor, o := range origins {
		want := image.Pt(640, 400).Add(o)
		for _, action := range pointerActionNames {
			in, res := runAs(t, "windows", origin, map[string]any{"action": action, "x": 640, "y": 400, "monitor": monitor})
			if res.Status != "completed" {
				t.Fatalf("%s: %+v", action, res)
			}
			if len(in.landed) == 0 || slices.ContainsFunc(in.landed, func(p image.Point) bool { return p != want }) {
				t.Errorf("%s on display %d landed at %v, want %v", action, monitor, in.landed, want)
			}
		}
	}
}

func TestComputerActionOnWindowsWithUnreadableOrigin(t *testing.T) {
	unreadable := func(int) (int, int, error) { return 0, 0, errors.New("no monitors found") }

	for _, action := range pointerActionNames {
		in, res := runAs(t, "windows", unreadable, map[string]any{"action": action, "x": 5, "y": 6, "monitor": 1})
		if res.Status != "failed" || !strings.Contains(res.Error, "display 1") || !strings.Contains(res.Error, "no monitors found") {
			t.Errorf("%s on display 1: status %q, error %q", action, res.Status, res.Error)
		}
		if len(in.landed) != 0 {
			t.Errorf("%s on display 1 sent input at %v", action, in.landed)
		}

		in, res = runAs(t, "windows", unreadable, map[string]any{"action": action, "x": 5, "y": 6})
		if res.Status != "completed" || len(in.landed) == 0 || in.landed[0] != image.Pt(5, 6) {
			t.Errorf("%s on display 0: %+v, landed %v", action, res, in.landed)
		}
	}

	in, res := runAs(t, "windows", unreadable, map[string]any{"action": "key", "key": "enter", "monitor": 1})
	if res.Status != "completed" || !slices.Equal(in.keys, []string{"enter"}) {
		t.Errorf("key: %+v, keys %v", res, in.keys)
	}
	in, res = runAs(t, "windows", unreadable, map[string]any{"action": "type", "text": "hi", "monitor": 1})
	if res.Status != "completed" || in.typed != "hi" {
		t.Errorf("type: %+v, typed %q", res, in.typed)
	}
}

// A secure desktop (UAC, lock screen) is captured from the primary display's
// origin whatever display is asked for, so the raw position is the right one.
func TestComputerActionOnWindowsSecureDesktopKeepsThePosition(t *testing.T) {
	want := image.Pt(640, 400)
	for name, origin := range map[string]func(int) (int, int, error){
		"readable": func(monitor int) (int, int, error) {
			o := []image.Point{{}, {X: 1920, Y: 200}, {X: -2560, Y: -300}}[monitor]
			return o.X, o.Y, nil
		},
		"unreadable": func(int) (int, int, error) { return 0, 0, errors.New("no monitors found") },
	} {
		for monitor := range 3 {
			for _, action := range pointerActionNames {
				in, res := runOnDesktop(t, "windows", true, origin, map[string]any{"action": action, "x": want.X, "y": want.Y, "monitor": monitor})
				if res.Status != "completed" {
					t.Errorf("%s origin: %s on display %d: status %q, error %q", name, action, monitor, res.Status, res.Error)
				}
				if len(in.landed) == 0 || slices.ContainsFunc(in.landed, func(p image.Point) bool { return p != want }) {
					t.Errorf("%s origin: %s on display %d landed at %v, want %v", name, action, monitor, in.landed, want)
				}
			}
		}
	}
}

// On a display that is not wider than the picture, macOS keeps the coordinates
// it was given. It never asks for an origin.
func TestComputerActionOnDarwinIsUnchanged(t *testing.T) {
	origin := func(int) (int, int, error) {
		t.Error("origin looked up on darwin")
		return 1920, 0, nil
	}
	in, res := runAs(t, "darwin", origin, map[string]any{"action": "left_click", "x": 5, "y": 6, "monitor": 1})
	if res.Status != "completed" || !slices.Equal(in.landed, []image.Point{{X: 5, Y: 6}}) {
		t.Errorf("%+v, landed %v", res, in.landed)
	}
}
