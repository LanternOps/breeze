package desktop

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
	return h.thread.inject(func() error { return h.inner.HandleEvent(ev) })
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
	return h.thread.inject(func() error { return h.inner.SendKeyPress(key, modifiers) })
}

func (h *threadInputHandler) SendKeyDown(key string) error {
	return h.thread.inject(func() error { return h.inner.SendKeyDown(key) })
}

func (h *threadInputHandler) SendKeyUp(key string) error {
	return h.thread.inject(func() error { return h.inner.SendKeyUp(key) })
}

// TypeText hands long text over in pieces, so that a release of the block and
// the input of other sessions go in between.
func (h *threadInputHandler) TypeText(text string) error {
	if text == "" {
		return nil
	}
	for _, piece := range splitPieces(text, pastePieceUnits) {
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
