package desktop

import (
	"log/slog"
	"slices"
	"strings"
)

// A thread that was given up keeps the block until the system call it hangs in
// returns. Until then Windows discards what the current thread sends, and
// SendInput reports success all the same. A lost press shows at once and can be
// repeated; a lost release leaves a key or button down on the device, although
// SafeInput counts it as released. So the releases of that time are kept, and
// sent once more as soon as the current thread's input is known to arrive.

// maxOwedReleases is more than the keys and buttons that can be down.
const maxOwedReleases = 128

type owedRelease struct {
	inner InputHandler
	up    InputEvent
}

// arrivesLocked reports whether what w sends arrives: w has the block itself,
// or no thread of ours has it. Worker goroutine only; the caller holds t.mu.
func (w *inputWorker) arrivesLocked() bool { return w.holds || w.t.block.lifted }

// settle runs before each injection, and when a given-up thread has ended. If
// it is open whether input arrives, it looks again. Once it does, it sends the
// kept releases, so none of them follows a newer press. Worker goroutine only.
func (w *inputWorker) settle() {
	t := w.t
	t.mu.Lock()
	known, on := w.arrivesLocked(), t.block.on
	t.mu.Unlock()
	if !known {
		if on {
			w.checkBlock()
		} else {
			_ = w.release()
		}
	}
	w.sendOwed()
}

// sendOwed sends the kept releases, if they arrive now. Worker goroutine only.
func (w *inputWorker) sendOwed() {
	sent := 0
	for {
		o, ok := w.nextOwed()
		if !ok {
			break
		}
		w.os.SyncDesktop(false)
		if w.retired() {
			break
		}
		if err := o.inner.HandleEvent(o.up); err != nil {
			slog.Warn("Release injection failed", "type", o.up.Type, "key", o.up.Key, "button", o.up.Button, "error", err.Error())
		}
		if w.retired() {
			break // the new thread sends it again
		}
		w.dropOwed(o.up)
		sent++
	}
	if sent > 0 {
		slog.Info("Remote releases sent again after the local-input block", "count", sent)
	}
}

func (w *inputWorker) nextOwed() (owedRelease, bool) {
	t := w.t
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w || len(t.owed) == 0 || !w.arrivesLocked() {
		return owedRelease{}, false
	}
	return t.owed[0], true
}

func (w *inputWorker) dropOwed(up InputEvent) {
	w.t.mu.Lock()
	defer w.t.mu.Unlock()
	w.t.dropOwedLocked(up)
}

func (t *inputThread) dropOwedLocked(up InputEvent) {
	t.owed = slices.DeleteFunc(t.owed, func(o owedRelease) bool {
		return o.up.Type == up.Type && o.up.Key == up.Key && o.up.Code == up.Code && o.up.Button == up.Button
	})
}

// voidReleases drops the kept release of the key or button that ev presses. It
// runs before the press is sent, because a thread that is given up in that call
// cannot stop the new one from sending the release after it. The press has a
// release of its own.
func (t *inputThread) voidReleases(ev InputEvent) {
	switch ev.Type {
	case "key_down", "mouse_down":
	default:
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.owed = slices.DeleteFunc(t.owed, func(o owedRelease) bool { return sameKeyOrButton(o.up, ev) })
}

// keepReleases runs after ev was injected on w. A key_press needs nothing: it is
// lost with the press in it. Worker goroutine only.
func (w *inputWorker) keepReleases(inner InputHandler, ev InputEvent) {
	switch ev.Type {
	case "key_up", "mouse_up":
	default:
		return
	}
	t := w.t
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w || w.arrivesLocked() {
		return // it arrived, or injectEvent sends the releases again
	}
	for _, up := range eventReleases(ev) {
		t.dropOwedLocked(up)
		if len(t.owed) < maxOwedReleases {
			t.owed = append(t.owed, owedRelease{inner, up})
		}
	}
}

// sameKeyOrButton reports whether Windows gets the same key or button for a and
// b (winKeyInputFor), however each of them names it.
func sameKeyOrButton(a, b InputEvent) bool {
	button := strings.HasPrefix(a.Type, "mouse_")
	switch {
	case button != strings.HasPrefix(b.Type, "mouse_"):
		return false
	case button:
		return heldButtonName(a.Button) == heldButtonName(b.Button)
	}
	ka, okA := physicalKey(a)
	kb, okB := physicalKey(b)
	if okA && okB {
		return ka == kb
	}
	// Which key has a name depends on the layout, so the same name is enough.
	vk := charToVK(a.Key)
	return vk != 0 && vk == charToVK(b.Key)
}

// physicalKey returns the key that is injected for ev, when that does not depend
// on the layout. A modifier without a code is the left one.
func physicalKey(ev InputEvent) (winCodeKey, bool) {
	if k, ok := winCodeKeys[ev.Code]; ok {
		return k, true
	}
	code := ""
	switch charToVK(ev.Key) {
	case 0x10: // VK_SHIFT
		code = "ShiftLeft"
	case 0x11: // VK_CONTROL
		code = "ControlLeft"
	case 0x12: // VK_MENU
		code = "AltLeft"
	case 0x5B: // VK_LWIN
		code = "MetaLeft"
	case 0x5C: // VK_RWIN
		code = "MetaRight"
	}
	k, ok := winCodeKeys[code]
	return k, ok
}
