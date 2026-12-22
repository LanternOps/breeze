package desktop

import (
	"runtime"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// catchHelperPanics installs a panic handler that reports where the panic was
// and ends the goroutine, where a helper's own handler ends the process.
// Without a guard the panic ends the test binary.
func catchHelperPanics(t *testing.T) <-chan string {
	t.Helper()
	where := make(chan string, 16)
	rtcguard.SetPanicHandler(func(w string, _ any, _ []byte) {
		where <- w
		runtime.Goexit()
	})
	t.Cleanup(func() { rtcguard.SetPanicHandler(nil) })
	return where
}

func wantPanicIn(t *testing.T, seen <-chan string, want string) {
	t.Helper()
	select {
	case got := <-seen:
		if got != want {
			t.Errorf("panic reported in %q, want %q", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("no panic was reported, want one in %q", want)
	}
}

type panickingInput struct{ stubInputHandler }

func (*panickingInput) HandleEvent(InputEvent) error { panic("injection") }

func TestInputWorkerPanicReachesTheHelper(t *testing.T) {
	seen := catchHelperPanics(t)
	si := NewSafeInput(&panickingInput{}, "panic")
	if err := si.HandleEvent(InputEvent{Type: "key_down", Key: "a"}); err == nil {
		t.Error("an event on a dead worker succeeded")
	}
	wantPanicIn(t, seen, "input worker")
}

type panickingBlockBackend struct{ stubInputBlockBackend }

func (*panickingBlockBackend) Unblock() error { panic("unblock") }

func TestInputBlockWatchdogPanicReachesTheHelper(t *testing.T) {
	seen := catchHelperPanics(t)
	m := &InputBlockManager{
		backend:     &panickingBlockBackend{stubInputBlockBackend{supported: true}},
		now:         time.Now,
		maxDuration: time.Millisecond,
	}
	if _, err := m.Engage(); err != nil {
		t.Fatal(err)
	}
	wantPanicIn(t, seen, "input block watchdog")
}

func TestSessionLifetimeWatcherPanicReachesTheHelper(t *testing.T) {
	seen := catchHelperPanics(t)
	m := &WsSessionManager{
		sessions: map[string]*WsStreamSession{},
		clock: &watchdogClock{
			now: func() time.Time { panic("clock") },
			ticks: func(time.Duration) (<-chan time.Time, func()) {
				c := make(chan time.Time, 1)
				c <- time.Now()
				return c, func() {}
			},
		},
	}
	m.startLeaseWatchdog("ws", &WsStreamSession{done: make(chan struct{})}, &RevocationLease{RenewEvery: time.Second})
	wantPanicIn(t, seen, "stream lease watcher")
}
