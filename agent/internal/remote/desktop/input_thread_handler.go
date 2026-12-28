package desktop

import "strings"

// threadInjector is a platform handler whose calls must all run on the input
// thread.
type threadInjector interface {
	InputHandler
	TextTyper
	modifierStateResetter
	ScreenGeometryRefresher
}

// threadInputHandler hands every call of a platform handler that touches the
// system to the input thread and waits for its result. Order, resets and
// releases stay with SafeInput, which has one of these per session.
type threadInputHandler struct {
	thread *inputThread
	inner  threadInjector
}

var (
	_ threadInjector  = (*threadInputHandler)(nil)
	_ TypeCharHandler = (*threadInputHandler)(nil)
)

// InputAvailable, SetDisplayOffset and SetAtLoginWindow only read or set
// fields. They must not wait for the thread (see SafeInput.SetDisplayOffset).

func (h *threadInputHandler) InputAvailable() bool      { return h.inner.InputAvailable() }
func (h *threadInputHandler) SetDisplayOffset(x, y int) { h.inner.SetDisplayOffset(x, y) }
func (h *threadInputHandler) SetAtLoginWindow(b bool)   { h.inner.SetAtLoginWindow(b) }

func (h *threadInputHandler) HandleEvent(ev InputEvent) error {
	return h.injectEvent(ev, func() error { return h.inner.HandleEvent(ev) })
}

// injectEvent injects ev with fn. When the thread was given up meanwhile, the
// releases in ev are sent once more on the current thread: SendInput from the
// former one arrives only while no other thread holds the block. Releases that
// the current thread sends while a former one still holds it are kept
// (keepReleases).
func (h *threadInputHandler) injectEvent(ev InputEvent, fn func() error) error {
	late, err := h.thread.injectLate(func(w *inputWorker) error {
		h.thread.voidReleases(ev)
		err := fn()
		w.keepReleases(h.inner, ev)
		return err
	})
	if late {
		for _, up := range eventReleases(ev) {
			_ = h.HandleEvent(up)
		}
	}
	return err
}

// eventReleases returns the releases that ev contains, without its lock-key
// state. A click is one SendInput call and needs none.
func eventReleases(ev InputEvent) []InputEvent {
	switch ev.Type {
	case "mouse_up":
		return []InputEvent{{Type: "mouse_up", X: ev.X, Y: ev.Y, Button: ev.Button}}
	case "key_up", "key_press":
		out := []InputEvent{{Type: "key_up", Key: ev.Key, Code: ev.Code}}
		if ev.Type == "key_press" {
			for _, m := range ev.Modifiers {
				switch m = strings.ToLower(m); m {
				case "meta", "cmd": // pressed as Ctrl, see sendModifierKey
					m = "ctrl"
				}
				out = append(out, InputEvent{Type: "key_up", Key: m})
			}
		}
		return out
	}
	return nil
}

func (h *threadInputHandler) SendMouseMove(x, y int) error {
	return h.thread.inject(func() error { return h.inner.SendMouseMove(x, y) })
}

func (h *threadInputHandler) SendMouseClick(x, y int, button string) error {
	return h.thread.inject(func() error { return h.inner.SendMouseClick(x, y, button) })
}

func (h *threadInputHandler) SendMouseDown(x, y int, button string) error {
	return h.thread.inject(func() error { return h.inner.SendMouseDown(x, y, button) })
}

func (h *threadInputHandler) SendMouseUp(x, y int, button string) error {
	return h.thread.inject(func() error { return h.inner.SendMouseUp(x, y, button) })
}

func (h *threadInputHandler) SendMouseScroll(x, y int, delta int) error {
	return h.thread.inject(func() error { return h.inner.SendMouseScroll(x, y, delta) })
}

func (h *threadInputHandler) SendKeyPress(key string, modifiers []string) error {
	ev := InputEvent{Type: "key_press", Key: key, Modifiers: modifiers}
	return h.injectEvent(ev, func() error { return h.inner.SendKeyPress(key, modifiers) })
}

func (h *threadInputHandler) SendKeyDown(key string) error {
	return h.injectEvent(InputEvent{Type: "key_down", Key: key}, func() error { return h.inner.SendKeyDown(key) })
}

func (h *threadInputHandler) SendKeyUp(key string) error {
	return h.injectEvent(InputEvent{Type: "key_up", Key: key}, func() error { return h.inner.SendKeyUp(key) })
}

// threadPieceUnits is the longest run of UTF-16 code units the thread types
// before others get a turn: one SendInput batch of TypeText.
const threadPieceUnits = 64

// TypeText hands long text over in pieces, so that a release of the block and
// the input of other sessions go in between.
func (h *threadInputHandler) TypeText(text string) error {
	if text == "" {
		return nil
	}
	for _, piece := range splitPieces(text, threadPieceUnits) {
		if err := h.thread.inject(func() error { return h.inner.TypeText(piece) }); err != nil {
			return err
		}
	}
	return nil
}

func (h *threadInputHandler) TypeChar(ch rune) error { return h.TypeText(string(ch)) }

func (h *threadInputHandler) ResetModifierState() error {
	return h.thread.inject(h.inner.ResetModifierState)
}

func (h *threadInputHandler) RefreshScreenGeometry() {
	_ = h.thread.inject(func() error { h.inner.RefreshScreenGeometry(); return nil })
}
