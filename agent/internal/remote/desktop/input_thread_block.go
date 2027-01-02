package desktop

import (
	"errors"
	"log/slog"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// The local-input block of the input thread. How Windows treats BlockInput:
//
//   - The block belongs to the thread that set it. Only that thread can lift
//     it, and only SendInput from that thread arrives while it is on.
//   - BlockInput(FALSE) fails when nothing is blocked, so a failure alone does
//     not say whether input is blocked. BlockInput(TRUE) does: it succeeds only
//     when nothing was blocked.
//   - The code assumes that BlockInput(TRUE) fails on a thread that is not on the
//     current input desktop, so SyncDesktop(true) always comes before it.
//   - Ctrl+Alt+Del at the device drops the block for good.
//   - The block ends with its thread.
//
// The block stands for "on the normal desktop": it is lifted on the security
// screen and for a UAC prompt, and set again afterwards.

// Block engages the block. It reports an error only when nothing is blocked,
// or when that could not be found out in time.
func (t *inputThread) Block() error {
	t.opMu.Lock()
	defer t.opMu.Unlock()
	var err error
	for range 2 { // the second time on a new thread
		w := t.current()
		request := t.nextRequest()
		err = w.runUrgent(t.timing.answer, func(w *inputWorker) error { return w.setBlock(request) })
		switch {
		case errors.Is(err, errInputThreadNoAnswer):
			t.nextRequest() // the late one must not count
			if !t.retire(w, err) {
				return err
			}
		case !errors.Is(err, errInputThreadRetired):
			return err
		}
	}
	return err
}

func (t *inputThread) nextRequest() uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.block.request++
	return t.block.request
}

func (w *inputWorker) setBlock(request uint64) error {
	w.os.SyncDesktop(true)
	normal, known := w.os.NormalDesktop()
	if !known {
		return errDesktopUnknown
	}

	t := w.t
	t.mu.Lock()
	if t.cur != w || t.block.request != request {
		t.mu.Unlock()
		return errInputThreadRetired
	}
	wasLifted := t.block.lifted
	t.block.refused = 0
	if !normal || time.Now().Before(t.block.notBefore) {
		t.block.on = true // the checks set it
		t.mu.Unlock()
		return nil
	}
	t.block.lifted = false
	t.mu.Unlock()

	set := w.os.BlockInput(true)
	if set {
		w.holds = true
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w || t.block.request != request {
		return errInputThreadRetired // lifted stays false, so a release follows
	}
	if !set && wasLifted {
		t.block.lifted = true
		return errBlockRefused
	}
	// Not set, but not lifted before either: an earlier block is still on.
	t.block.on = true
	return nil
}

// Unblock lifts the block. A nil error means that the release is confirmed.
func (t *inputThread) Unblock() error {
	t.opMu.Lock()
	defer t.opMu.Unlock()
	t.mu.Lock()
	t.block.on = false
	t.block.request++
	t.mu.Unlock()
	return t.lift()
}

// PauseForSAS lifts the block before Ctrl+Alt+Del is sent. resume must be
// called once it was sent, or not; the block is set again when the normal
// desktop is back, or after the shortest pause if the desktop never changed.
func (t *inputThread) PauseForSAS() (resume func(), err error) {
	t.opMu.Lock()
	defer t.opMu.Unlock()
	t.mu.Lock()
	t.block.notBefore = time.Now().Add(t.timing.sasMax)
	t.mu.Unlock()

	if err := t.lift(); err != nil {
		t.mu.Lock()
		t.block.notBefore = time.Time{}
		t.mu.Unlock()
		return nil, err
	}
	return func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if !t.block.notBefore.IsZero() { // else the desktop has changed already
			t.block.notBefore = time.Now().Add(t.timing.sas)
		}
	}, nil
}

// On reports whether the block is still wanted, or was given up as lost.
func (t *inputThread) On() bool { return t.blockOn() }

// lift releases the block and confirms it. When the thread cannot confirm it
// or does not answer, the thread is given up, its end lifts the block, and the
// new thread confirms that. Caller holds opMu, and the block is off or paused.
func (t *inputThread) lift() error {
	deadline := time.Now().Add(t.timing.answer + t.timing.settle)
	replaced := 0
	for {
		t.mu.Lock()
		lifted := t.block.lifted
		t.mu.Unlock()
		if lifted {
			return nil
		}
		w := t.current()
		var holds bool // read only after an answer
		err := w.runUrgent(min(t.timing.answer, max(time.Until(deadline), inputSettleStep)), func(w *inputWorker) error {
			err := w.release()
			holds = w.holds
			return err
		})
		switch {
		case err == nil:
			return nil
		case errors.Is(err, errInputThreadRetired):
			replaced++
		case errors.Is(err, errInputThreadNoAnswer) || holds:
			if replaced >= maxReplacements || !t.retire(w, err) {
				return err
			}
			replaced++
		case replaced == 0:
			return err // not this thread's block, so its end would lift nothing
		}
		if !time.Now().Before(deadline) {
			return err
		}
		time.Sleep(inputSettleStep)
	}
}

// release lifts the block on its thread and records only a confirmed result.
func (w *inputWorker) release() error {
	if w.confirmedOff() {
		return nil // by the call before; to ask again would block for a moment
	}
	if !w.os.BlockInput(false) {
		w.os.SyncDesktop(true) // TRUE needs the current input desktop
		if w.retired() {
			return errInputThreadRetired // its end lifts what it holds
		}
		if !w.os.BlockInput(true) {
			if w.holds {
				return errReleaseUnconfirmed
			}
			return errBlockNotOurs
		}
		// Nothing was blocked, and now this thread blocks.
		w.holds = true
		if !w.os.BlockInput(false) {
			return errReleaseUnconfirmed
		}
	}
	w.holds = false
	w.t.mu.Lock()
	defer w.t.mu.Unlock()
	if w.t.cur != w {
		return errInputThreadRetired
	}
	w.t.block.lifted = true
	return nil
}

func (w *inputWorker) confirmedOff() bool {
	w.t.mu.Lock()
	defer w.t.mu.Unlock()
	return w.t.cur == w && w.t.block.lifted
}

// checkBlock runs regularly while the block is on. On the normal desktop it
// sets the block, which does nothing while it is still on; on any other
// desktop, and when it cannot read which one it is, it lifts it.
func (w *inputWorker) checkBlock() {
	t := w.t
	w.os.SyncDesktop(true)
	normal, _ := w.os.NormalDesktop()

	t.mu.Lock()
	b := &t.block
	if t.cur != w || !b.on {
		t.mu.Unlock()
		return
	}
	if !normal {
		b.notBefore = time.Time{}
		lifted := b.lifted
		t.mu.Unlock()
		if lifted {
			return
		}
		if err := w.release(); err != nil && w.holds {
			t.retire(w, err)
		}
		return
	}
	if time.Now().Before(b.notBefore) {
		t.mu.Unlock()
		return
	}
	wasLifted := b.lifted
	// Before the call: whoever switches the block off now must release it.
	b.lifted = false
	t.mu.Unlock()

	set := w.os.BlockInput(true)
	if set {
		w.holds = true
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w {
		return
	}
	if set || !wasLifted {
		if set {
			slog.Info("Local input blocked again on the normal desktop")
		}
		b.refused = 0
		return
	}
	b.lifted = true
	if !b.on {
		return
	}
	if b.refused++; b.refused >= maxBlockRefusals {
		b.on = false
		if t.onLost != nil {
			go rtcguard.Func1("input block lost", t.onLost)(errBlockLost)
		}
	}
}

// inputThreadBlockBackend is the block backend of a platform with an input
// thread.
type inputThreadBlockBackend struct{ *inputThread }

func (inputThreadBlockBackend) Supported() bool { return true }

func (b inputThreadBlockBackend) OnLost(fn func(error)) { b.onLost = fn }
