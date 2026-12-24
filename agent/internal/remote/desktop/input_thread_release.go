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

// keepReleases runs after ev was injected on w. Worker goroutine only.
func (w *inputWorker) keepReleases(inner InputHandler, ev InputEvent) {
	t := w.t
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w || w.arrivesLocked() {
		return // it arrived, or injectEvent sends the releases again
	}
	switch ev.Type {
	case "key_down", "mouse_down":
		// Held again, so an earlier release must not follow. Its own one will.
		t.owed = slices.DeleteFunc(t.owed, func(o owedRelease) bool { return sameKeyOrButton(o.up, ev) })
	default:
		for _, up := range eventReleases(ev) {
			t.dropOwedLocked(up)
			if len(t.owed) < maxOwedReleases {
				t.owed = append(t.owed, owedRelease{inner, up})
			}
		}
	}
}

// sameKeyOrButton reports whether a and b may name the same key or button. A
// key without a code can be any key with its name.
func sameKeyOrButton(a, b InputEvent) bool {
	button := strings.HasPrefix(a.Type, "mouse_")
	switch {
	case button != strings.HasPrefix(b.Type, "mouse_"):
		return false
	case button:
		return heldButtonName(a.Button) == heldButtonName(b.Button)
	case a.Code != "" && b.Code != "":
		return a.Code == b.Code
	}
	return heldKeyName(a.Key) == heldKeyName(b.Key)
}
