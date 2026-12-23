package desktop

import (
	"errors"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"
)

// startWsInput starts a stream whose input goes to inner.
func startWsInput(t *testing.T, m *WsSessionManager, id string, inner InputHandler) *WsStreamSession {
	t.Helper()
	_, _, stream, err := m.StartSession(id, 0, DefaultStreamConfig(), observerLease(), noopSend)
	if err != nil {
		t.Fatal(err)
	}
	stream.inputHandler = NewSafeInput(inner, id)
	t.Cleanup(func() { m.StopSession(id) })
	return stream
}

func newWsInputManager() *WsSessionManager {
	return NewWsSessionManagerForTest(func() ScreenCapturer { return observerCapturer{} })
}

func sendWs(t *testing.T, m *WsSessionManager, id string, ev InputEvent) {
	t.Helper()
	if err := m.HandleInput(id, ev); err != nil {
		t.Fatalf("%+v: %v", ev, err)
	}
}

func wantInjected(t *testing.T, r *workerRecorder, want ...string) {
	t.Helper()
	if got := r.snapshot(); !slices.Equal(got, want) {
		t.Fatalf("injected %q, want %q", got, want)
	}
}

func TestReleaseHeldInputWithoutASession(t *testing.T) {
	if sessions, released := newWsInputManager().ReleaseHeldInput("test"); sessions != 0 || released != 0 {
		t.Fatalf("sessions=%d released=%d, want 0 and 0", sessions, released)
	}
}

// Every stream is released, and goes on taking input.
func TestReleaseHeldInputOfTwoSessions(t *testing.T) {
	m := newWsInputManager()
	one, two := &workerRecorder{}, &workerRecorder{}
	startWsInput(t, m, "one", one)
	startWsInput(t, m, "two", two)
	sendWs(t, m, "one", InputEvent{Type: "key_down", Key: "shift"})
	sendWs(t, m, "one", InputEvent{Type: "mouse_down", X: 3, Y: 4, Button: "left"})
	sendWs(t, m, "two", InputEvent{Type: "key_down", Key: "ctrl"})

	if sessions, released := m.ReleaseHeldInput("test"); sessions != 2 || released != 3 {
		t.Fatalf("sessions=%d released=%d, want 2 and 3", sessions, released)
	}
	wantInjected(t, one, "key_down:shift", "mouse_down:3,4:left", "mouse_up:3,4:left", "key_up:shift")
	wantInjected(t, two, "key_down:ctrl", "key_up:ctrl")

	sendWs(t, m, "two", InputEvent{Type: "key_press", Key: "a"})
	wantInjected(t, two, "key_down:ctrl", "key_up:ctrl", "key_press:a:")
	if sessions, released := m.ReleaseHeldInput("test"); sessions != 2 || released != 0 {
		t.Fatalf("second release: sessions=%d released=%d, want 2 and 0", sessions, released)
	}
}

// The key-up of a key that was released already presses nothing, and the key
// works as before afterwards.
func TestLateKeyUpAfterAReleaseDoesNoHarm(t *testing.T) {
	m := newWsInputManager()
	rec := &workerRecorder{}
	startWsInput(t, m, "one", rec)
	sendWs(t, m, "one", InputEvent{Type: "key_down", Key: "shift"})
	m.ReleaseHeldInput("test")

	sendWs(t, m, "one", InputEvent{Type: "key_up", Key: "shift"})
	wantInjected(t, rec, "key_down:shift", "key_up:shift", "key_up:shift")
	if _, released := m.ReleaseHeldInput("test"); released != 0 {
		t.Fatalf("released %d after the late key-up, want 0", released)
	}
	sendWs(t, m, "one", InputEvent{Type: "key_down", Key: "shift"})
	if _, released := m.ReleaseHeldInput("test"); released != 1 {
		t.Fatalf("released %d after a new key-down, want 1", released)
	}
}

// A release that did not land is not counted.
func TestReleaseHeldInputCountsWhatLanded(t *testing.T) {
	m := newWsInputManager()
	rec := &workerRecorder{}
	startWsInput(t, m, "one", rec)
	sendWs(t, m, "one", InputEvent{Type: "key_down", Key: "shift"})
	sendWs(t, m, "one", InputEvent{Type: "key_down", Key: "ctrl"})
	rec.mu.Lock()
	rec.failKey = "ctrl"
	rec.mu.Unlock()
	if _, released := m.ReleaseHeldInput("test"); released != 1 {
		t.Fatalf("released %d, want 1", released)
	}
}

// Neither a session that hangs nor a start or stop in progress holds up the
// release of another session.
func TestReleaseHeldInputDoesNotWaitForOthers(t *testing.T) {
	m := newWsInputManager()
	stuck, free := newBlockingRecorder(), &workerRecorder{}
	startWsInput(t, m, "stuck", stuck)
	startWsInput(t, m, "free", free)
	sendWs(t, m, "free", InputEvent{Type: "key_down", Key: "shift"})
	pressed := make(chan struct{})
	go func() {
		defer close(pressed)
		_ = m.HandleInput("stuck", InputEvent{Type: "key_down", Key: "alt"})
	}()
	<-stuck.entered

	m.mu.Lock()
	answer := make(chan bool, 1)
	go func() { answer <- m.HasLiveSession() }()
	var live bool
	select {
	case live = <-answer:
	case <-time.After(time.Second):
		t.Error("HasLiveSession waits for a start or stop in progress")
	}
	done := make(chan struct{})
	go func() { defer close(done); m.ReleaseHeldInput("test") }()
	deadline := time.Now().Add(time.Second)
	for lastCall(free) != "key_up:shift" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	got := lastCall(free)
	m.mu.Unlock()
	if !live {
		t.Error("HasLiveSession = false")
	}
	if got != "key_up:shift" {
		t.Errorf("the free session's last call = %q, want key_up:shift", got)
	}

	// The key that hung comes up as soon as its handler returns.
	close(stuck.block)
	<-pressed
	<-done
	waitFor(t, "release of the stuck session", func() bool { return lastCall(stuck) == "key_up:alt" })
}

func TestHasLiveSessionFollowsEveryChange(t *testing.T) {
	m := newWsInputManager()
	check := func(when string, want bool) {
		t.Helper()
		if got := m.HasLiveSession(); got != want {
			t.Fatalf("%s: HasLiveSession = %v, want %v", when, got, want)
		}
	}
	check("new manager", false)
	startWsInput(t, m, "one", &workerRecorder{})
	check("after a start", true)
	m.StopSession("one")
	check("after a stop", false)
	stream := startWsInput(t, m, "one", &workerRecorder{})
	m.StopExact("one", stream)
	check("after an exact stop", false)
	startWsInput(t, m, "one", &workerRecorder{})
	startWsInput(t, m, "two", &workerRecorder{})
	m.StopSession("one")
	check("with one of two left", true)
	m.StopAll()
	check("after StopAll", false)
}

// Presses and releases of the operator race the release. When both are done,
// and one more release has run, as after a lost connection, nothing is down.
func TestReleaseHeldInputRacesKeyDowns(t *testing.T) {
	m := newWsInputManager()
	rec := &workerRecorder{}
	startWsInput(t, m, "one", rec)
	for turn := range 300 {
		key := "k" + strconv.Itoa(turn)
		var wg sync.WaitGroup
		wg.Go(func() { _ = m.HandleInput("one", InputEvent{Type: "key_down", Key: key}) })
		wg.Go(func() { m.ReleaseHeldInput("test") })
		wg.Wait()
		m.ReleaseHeldInput("test")
		calls := rec.snapshot()
		if slices.Contains(calls, "key_down:"+key) && calls[len(calls)-1] != "key_up:"+key {
			t.Fatalf("turn %d: %q stays down", turn, key)
		}
	}
}

// A start that fails has already stopped the stream it was to replace.
func TestHasLiveSessionAfterAFailedReplacement(t *testing.T) {
	var boundsErr error
	m := NewWsSessionManagerForTest(func() ScreenCapturer { return observerCapturer{boundsErr: boundsErr} })
	startWsInput(t, m, "one", &workerRecorder{})
	boundsErr = errors.New("no screen")
	if _, _, _, err := m.StartSession("one", 0, DefaultStreamConfig(), observerLease(), noopSend); err == nil {
		t.Fatal("the start did not fail")
	}
	if m.HasLiveSession() {
		t.Fatal("HasLiveSession = true after a failed replacement")
	}
}
