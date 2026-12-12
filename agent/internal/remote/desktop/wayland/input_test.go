package wayland

import (
	"errors"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

type fakePortal struct {
	moves   [][2]float64
	buttons [][2]uint32
	axes    []struct {
		axis  uint32
		steps int32
	}
	keys []struct {
		sym   uint32
		state uint32
	}
}

func (f *fakePortal) pointerMotion(x, y float64) error {
	f.moves = append(f.moves, [2]float64{x, y})
	return nil
}
func (f *fakePortal) pointerButton(button, state uint32) error {
	f.buttons = append(f.buttons, [2]uint32{button, state})
	return nil
}
func (f *fakePortal) pointerAxis(axis uint32, steps int32) error {
	f.axes = append(f.axes, struct {
		axis  uint32
		steps int32
	}{axis, steps})
	return nil
}
func (f *fakePortal) keyboardKeysym(keysym, state uint32) error {
	f.keys = append(f.keys, struct {
		sym   uint32
		state uint32
	}{keysym, state})
	return nil
}

func TestInputIgnoresTheX11MonitorOffset(t *testing.T) {
	p := &fakePortal{}
	h := newPortalInput(p, nil)
	h.SetDisplayOffset(100, 200)
	if err := h.SendMouseMove(3, 4); err != nil {
		t.Fatal(err)
	}
	if h.offX != 100 || h.offY != 200 {
		t.Fatalf("offset = %d,%d", h.offX, h.offY)
	}
	if len(p.moves) != 1 || p.moves[0] != [2]float64{3, 4} {
		t.Fatalf("moves = %v, want the stream coordinate without the monitor offset", p.moves)
	}
}

func TestInputStaysOnItsOwnShare(t *testing.T) {
	ended, live := &fakePortal{}, &fakePortal{}
	dead := newPortalInput(ended, func() error { return desktop.ErrShareStopped })
	open := newPortalInput(live, func() error { return nil })
	if err := dead.SendMouseMove(1, 2); !errors.Is(err, desktop.ErrShareStopped) {
		t.Fatalf("ended share move = %v", err)
	}
	if err := dead.SendKeyDown("a"); !errors.Is(err, desktop.ErrShareStopped) {
		t.Fatalf("ended share key = %v", err)
	}
	if err := open.SendMouseMove(8, 9); err != nil {
		t.Fatal(err)
	}
	if len(ended.moves) != 0 || len(ended.keys) != 0 {
		t.Fatalf("ended share injected %+v", ended)
	}
	if len(live.moves) != 1 || live.moves[0] != [2]float64{8, 9} {
		t.Fatalf("live share moves = %v", live.moves)
	}
}

func TestKeyUsesX11Keysym(t *testing.T) {
	p := &fakePortal{}
	h := newPortalInput(p, nil)
	if err := h.SendKeyDown("!"); err != nil {
		t.Fatal(err)
	}
	want, ok := x11.KeysymForName("!")
	if !ok || len(p.keys) != 1 || p.keys[0].sym != want || p.keys[0].state != 1 {
		t.Fatalf("keys = %+v, want keysym %d down", p.keys, want)
	}
	if err := h.SendKeyDown("not-a-key"); err == nil {
		t.Fatal("unknown key was sent")
	}
}

func TestScrollMatchesX11Direction(t *testing.T) {
	p := &fakePortal{}
	h := newPortalInput(p, nil)
	if err := h.HandleEvent(desktop.InputEvent{Type: "mouse_scroll", X: 1, Y: 2, Delta: 3, DeltaX: -1}); err != nil {
		t.Fatal(err)
	}
	if len(p.axes) != 2 || p.axes[0].axis != 0 || p.axes[0].steps != -3 || p.axes[1].axis != 1 || p.axes[1].steps != -1 {
		t.Fatalf("axes = %+v", p.axes)
	}
}
