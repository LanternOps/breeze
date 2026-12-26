package wayland

import (
	"fmt"
	"slices"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

// portalSender is one open RemoteDesktop session. Each share has its own;
// input is never routed through a process-global capture pipe.
type portalSender interface {
	pointerMotion(x, y float64) error
	pointerButton(button, state uint32) error
	pointerAxis(axis uint32, steps int32) error
	keyboardKeysym(keysym, state uint32) error
}

type portalInput struct {
	sender portalSender
	alive  func() error
	offX   int
	offY   int
}

func newPortalInput(sender portalSender, alive func() error) *portalInput {
	if alive == nil {
		alive = func() error { return nil }
	}
	return &portalInput{sender: sender, alive: alive}
}

var _ desktop.InputHandler = (*portalInput)(nil)

func (h *portalInput) SetDisplayOffset(x, y int) {
	// Stored so the session can call it. Portal coordinates are already in
	// the shared stream, so the X11 monitor offset is not applied.
	h.offX, h.offY = x, y
}

func (h *portalInput) InputAvailable() bool { return h.alive() == nil }

func (h *portalInput) SetAtLoginWindow(bool) {}

func (h *portalInput) SendMouseMove(x, y int) error {
	if err := h.alive(); err != nil {
		return err
	}
	// The stored display offset is the X11 monitor origin. This stream is
	// already the shared portal image, so the offset is not added.
	_ = h.offX
	_ = h.offY
	return h.sender.pointerMotion(float64(x), float64(y))
}

func (h *portalInput) SendMouseDown(x, y int, button string) error {
	if err := h.SendMouseMove(x, y); err != nil {
		return err
	}
	return h.sender.pointerButton(buttonCode(button), 1)
}

func (h *portalInput) SendMouseUp(x, y int, button string) error {
	if err := h.SendMouseMove(x, y); err != nil {
		return err
	}
	return h.sender.pointerButton(buttonCode(button), 0)
}

func (h *portalInput) SendMouseClick(x, y int, button string) error {
	if err := h.SendMouseDown(x, y, button); err != nil {
		return err
	}
	return h.SendMouseUp(x, y, button)
}

func (h *portalInput) SendMouseScroll(x, y int, delta int) error {
	return h.sendScroll(x, y, delta, 0)
}

// sendScroll uses portal discrete steps. Positive delta matches the X11 path
// (scroll up). Portal vertical steps are positive downward.
func (h *portalInput) sendScroll(x, y, delta, deltaX int) error {
	if err := h.SendMouseMove(x, y); err != nil {
		return err
	}
	if delta != 0 {
		if err := h.sender.pointerAxis(0, int32(-delta)); err != nil {
			return err
		}
	}
	if deltaX != 0 {
		if err := h.sender.pointerAxis(1, int32(deltaX)); err != nil {
			return err
		}
	}
	return nil
}

func (h *portalInput) SendKeyPress(key string, modifiers []string) error {
	for _, m := range modifiers {
		if err := h.SendKeyDown(canonicalKeyName(m)); err != nil {
			return err
		}
	}
	if err := h.SendKeyDown(key); err != nil {
		return err
	}
	if err := h.SendKeyUp(key); err != nil {
		return err
	}
	for _, m := range slices.Backward(modifiers) {
		if err := h.SendKeyUp(canonicalKeyName(m)); err != nil {
			return err
		}
	}
	return nil
}

func (h *portalInput) SendKeyDown(key string) error { return h.sendKey(key, 1) }

func (h *portalInput) SendKeyUp(key string) error { return h.sendKey(key, 0) }

func (h *portalInput) sendKey(key string, state uint32) error {
	if err := h.alive(); err != nil {
		return err
	}
	name := canonicalKeyName(key)
	sym, ok := x11.KeysymForName(name)
	if !ok || sym == 0 {
		return fmt.Errorf("unknown key %q", key)
	}
	return h.sender.keyboardKeysym(sym, state)
}

func (h *portalInput) HandleEvent(event desktop.InputEvent) error {
	switch event.Type {
	case "mouse_move":
		return h.SendMouseMove(event.X, event.Y)
	case "mouse_click":
		return h.SendMouseClick(event.X, event.Y, event.Button)
	case "mouse_down":
		return h.SendMouseDown(event.X, event.Y, event.Button)
	case "mouse_up":
		return h.SendMouseUp(event.X, event.Y, event.Button)
	case "mouse_scroll":
		return h.sendScroll(event.X, event.Y, event.Delta, event.DeltaX)
	case "key_press":
		return h.SendKeyPress(event.Key, event.Modifiers)
	case "key_down":
		return h.SendKeyDown(event.Key)
	case "key_up":
		return h.SendKeyUp(event.Key)
	default:
		return fmt.Errorf("unknown event type: %s", event.Type)
	}
}
