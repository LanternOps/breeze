package desktop

import (
	"slices"
	"testing"
	"time"
)

func (l *inputLab) arrivals(what string) int {
	l.win.mu.Lock()
	defer l.win.mu.Unlock()
	n := 0
	for _, got := range l.win.arrived {
		if got == what {
			n++
		}
	}
	return n
}

// pass waits until the current thread has nothing left to do but new input.
func (l *inputLab) pass() {
	l.t.Helper()
	l.eventually("the state of the block is known", func() bool {
		known := false
		_ = l.thread.current().runUrgent(time.Second, func(w *inputWorker) error {
			w.t.mu.Lock()
			defer w.t.mu.Unlock()
			known = w.arrivesLocked()
			return nil
		})
		return known
	})
	_ = l.thread.inject(func() error { return nil })
}

// lostRelease leaves a session with a release of Shift that was discarded. The
// thread that holds the block hangs in the input of another session, and nothing
// but input or its end makes the new thread look at the block. comeBack lets it
// go on.
func lostRelease(t *testing.T, retry time.Duration) (l *inputLab, hanging, s *labSession, comeBack func()) {
	t.Helper()
	timing := testInputTiming
	timing.check = time.Hour
	l = newInputLab(t, timing)
	l.mgr.retryFirst = retry
	hanging, s = l.session("a"), l.session("b")
	hanging.block(true)
	_ = s.inputHandler.HandleEvent(down("shift"))
	l.want("press arrived", l.win.got("key_down shift"), true)
	letGo, pressed := l.hangEvent(hanging, down("a"))
	for range 3 {
		_ = s.inputHandler.HandleEvent(up("shift"))
	}
	l.want("release discarded", l.win.discarded("key_up shift"), true)
	l.want("release arrived", l.win.got("key_up shift"), false)
	return l, hanging, s, func() {
		t.Helper()
		letGo()
		if err := <-pressed; err != nil {
			t.Errorf("the press that hung = %v", err)
		}
	}
}

func up(name string) InputEvent   { return InputEvent{Type: "key_up", Key: name} }
func down(name string) InputEvent { return InputEvent{Type: "key_down", Key: name} }

// A press comes back on a thread that was given up. Its session goes on before
// that thread has lifted the block, so Windows discards the release.
func TestReleaseLostToTheBlockOfAGivenUpThreadIsSentAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		press   InputEvent
		release func(*labSession)
		lost    string
		want    string
	}{
		"key up":      {down("shift"), func(s *labSession) { _ = s.inputHandler.HandleEvent(up("shift")) }, "key_up shift", "key_up shift"},
		"reset":       {down("shift"), func(s *labSession) { s.safeInput().ReleaseAll("test") }, "key_up shift", "key_up shift"},
		"session end": {down("shift"), func(s *labSession) { s.Stop() }, "key_up shift", "key_up shift"},
		"button up": {InputEvent{Type: "mouse_down", Button: "left"}, func(s *labSession) {
			_ = s.inputHandler.HandleEvent(InputEvent{Type: "mouse_up", Button: "left"})
		}, "mouse_up left", "mouse_up left"},
		"modifier of a key press": {down("a"), func(s *labSession) {
			_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_press", Key: "c", Modifiers: []string{"shift"}})
		}, "key_press c", "key_up shift"},
	} {
		for _, wanted := range []bool{false, true} {
			t.Run(name+map[bool]string{false: ", block switched off", true: ", block wanted"}[wanted], func(t *testing.T) {
				timing := testInputTiming
				timing.check = time.Hour // the end of the given-up thread is enough
				l := newInputLab(t, timing)
				l.mgr.retryFirst = time.Hour
				s, other := l.session("a"), l.session("b")
				s.safeInput().closeTimeout = 20 * time.Millisecond
				s.block(true)
				before := l.thread.current()
				letGo, pressed := l.hangEvent(s, tc.press)
				other.key("k") // waits, so the thread is given up
				l.want("thread replaced", l.thread.current() != before, true)
				if !wanted {
					s.block(false)
				}
				lift := l.hangAt(&l.win.hangLift)
				letGo()
				if err := <-pressed; err != nil {
					t.Errorf("press = %v", err)
				}
				released := make(chan struct{})
				go func() { defer close(released); tc.release(s) }()
				l.eventually("the release is discarded", func() bool { return l.win.discarded(tc.lost) })
				l.want("release arrived", l.win.got(tc.want), false)
				lift()
				l.eventually("the release arrives", func() bool { return l.win.got(tc.want) })
				waitClosed(t, "the release", released)
				l.pass()
				if n := l.arrivals(tc.want); n != 1 {
					t.Errorf("the release arrived %d times, want once", n)
				}
			})
		}
	}
}

// The thread hangs in the input of one session, and another one lets go.
func TestReleaseOfAnotherSessionIsSentAgain(t *testing.T) {
	l, _, _, comeBack := lostRelease(t, time.Hour)
	comeBack()
	l.eventually("the release arrives", func() bool { return l.win.got("key_up shift") })
	l.pass()
	if n := l.arrivals("key_up shift"); n != 1 {
		t.Errorf("the release arrived %d times, want once", n)
	}
	l.want("blocked again", l.blocked(), true)
}

// No input and no end of a thread follows, only the confirmed release of the
// block.
func TestLostReleaseIsSentOnceTheBlockIsConfirmedAsOff(t *testing.T) {
	l, hanging, _, _ := lostRelease(t, 10*time.Millisecond)
	hanging.block(false)
	l.want("engaged", l.mgr.IsEngaged(), true)
	l.win.set(func() { l.win.owner = 0 })
	l.eventually("the release arrives", func() bool { return l.win.got("key_up shift") })
}

func TestLostReleaseGoesAheadOfTheNextPress(t *testing.T) {
	l, _, s, _ := lostRelease(t, time.Hour)
	l.win.set(func() { l.win.owner = 0 })
	_ = s.inputHandler.HandleEvent(down("shift"))
	l.win.set(func() {
		if want := []string{"key_down shift", "key_up shift", "key_down shift"}; !slices.Equal(l.win.arrived, want) {
			t.Errorf("arrived %v, want %v", l.win.arrived, want)
		}
	})
}

// The thread hangs in a check of the block, with no input on it.
func TestReleaseDuringAHangingCheckIsSentAgain(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	_ = s.inputHandler.HandleEvent(down("shift"))
	letGo := l.hangAt(&l.win.hangBlock)
	l.eventually("a check hangs", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hangBlock.Store(nil)
	s.block(false) // not confirmed, and the thread is given up
	_ = s.inputHandler.HandleEvent(up("shift"))
	l.want("release discarded", l.win.discarded("key_up shift"), true)
	letGo()
	l.eventually("the release arrives", func() bool { return l.win.got("key_up shift") })
}

// The key was pressed again meanwhile, so the earlier release is void.
func TestLostReleaseIsVoidAfterANewPress(t *testing.T) {
	l, _, s, comeBack := lostRelease(t, time.Hour)
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_down", Key: "Shift", Code: "ShiftLeft"})
	comeBack()
	l.pass()
	l.want("released while held", l.win.got("key_up shift"), false)
	_ = s.inputHandler.HandleEvent(up("shift"))
	l.pass()
	if n := l.arrivals("key_up shift"); n != 1 {
		t.Errorf("the release arrived %d times, want once", n)
	}
}

func TestLostReleasesAreBounded(t *testing.T) {
	l, _, s, comeBack := lostRelease(t, time.Hour)
	owed := func() int {
		l.thread.mu.Lock()
		defer l.thread.mu.Unlock()
		return len(l.thread.owed)
	}
	if n := owed(); n != 1 {
		t.Errorf("%d releases kept for one key, want 1", n)
	}
	for i := range maxOwedReleases + 10 {
		_ = s.inputHandler.HandleEvent(up(string(rune('0' + i))))
	}
	if n := owed(); n != maxOwedReleases {
		t.Errorf("%d releases kept, want %d", n, maxOwedReleases)
	}
	comeBack()
	l.pass()
	if n := owed(); n != 0 {
		t.Errorf("%d releases kept after they were sent", n)
	}
}

func TestSameKeyOrButton(t *testing.T) {
	left := InputEvent{Type: "key_down", Key: "Shift", Code: "ShiftLeft"}
	right := InputEvent{Type: "key_up", Key: "shift", Code: "ShiftRight"}
	for name, tc := range map[string]struct {
		a, b InputEvent
		want bool
	}{
		"same code":             {left, InputEvent{Type: "key_up", Key: "!", Code: "ShiftLeft"}, true},
		"left and right":        {left, right, false},
		"code against name":     {right, down("SHIFT"), true},
		"two names for one key": {down("Control"), up("ctrl"), true},
		"other key":             {down("a"), up("b"), false},
		"unnamed is left":       {InputEvent{Type: "mouse_down"}, InputEvent{Type: "mouse_up", Button: "Left"}, true},
		"other button":          {InputEvent{Type: "mouse_down", Button: "right"}, InputEvent{Type: "mouse_up", Button: "left"}, false},
		"key against button":    {InputEvent{Type: "key_down"}, InputEvent{Type: "mouse_up"}, false},
	} {
		if got := sameKeyOrButton(tc.a, tc.b); got != tc.want {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}
