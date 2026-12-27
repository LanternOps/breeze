package desktop

import (
	"bytes"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// downRecorder keeps what is down on the device, as the OS would.
type downRecorder struct {
	stubInputHandler
	mu        sync.Mutex
	down      map[string]bool
	presses   int
	onRelease func(ev InputEvent) // before a release takes effect, without mu
}

func (r *downRecorder) HandleEvent(ev InputEvent) error {
	what, action, _ := strings.Cut(ev.Type, "_")
	id := what + ":" + ev.Key + ev.Code + ev.Button
	if action == "up" && r.onRelease != nil {
		r.onRelease(ev)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	switch action {
	case "down":
		r.down[id] = true
		r.presses++
	case "up":
		delete(r.down, id)
	}
	return nil
}

func (r *downRecorder) state() (down []string, presses int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return sortedKeysOf(r.down), r.presses
}

func sortedKeysOf(m map[string]bool) []string {
	set := make(map[string]struct{}, len(m))
	for k := range m {
		set[k] = struct{}{}
	}
	return sortedSetKeys(set)
}

var closeRacePresses = map[string]InputEvent{
	"key":              {Type: "key_down", Key: "x"},
	"mouse button":     {Type: "mouse_down", X: 3, Y: 4, Button: "right"},
	"modifier":         {Type: "key_down", Key: "shift"},
	"modifier by code": {Type: "key_down", Key: "ctrl", Code: "ControlRight"},
}

// newLatePress returns an input that holds "a", and queues late while the
// release of "a" runs: behind the release that Close asks for, before Close
// ends the worker.
func newLatePress(late InputEvent) (*SafeInput, *downRecorder) {
	rec := &downRecorder{down: map[string]bool{}}
	s := NewSafeInput(rec, "close-race")
	rec.onRelease = func(ev InputEvent) {
		if ev.Key != "a" {
			return
		}
		go func() { _ = s.HandleEvent(late) }()
		for deadline := time.Now().Add(5 * time.Second); len(s.jobs) == 0 && time.Now().Before(deadline); {
			time.Sleep(10 * time.Microsecond)
		}
	}
	_ = s.HandleEvent(InputEvent{Type: "key_down", Key: "a"})
	return s, rec
}

// What is pressed between the last release and the end of the worker does not
// stay down.
func TestCloseReleasesWhatIsPressedAfterTheRelease(t *testing.T) {
	for name, late := range closeRacePresses {
		t.Run(name, func(t *testing.T) {
			landed := 0
			for round := range 200 {
				s, rec := newLatePress(late)
				s.Close()
				down, presses := rec.state()
				if len(down) != 0 {
					t.Fatalf("round %d: %q left down", round, down)
				}
				landed += presses - 1
			}
			if landed == 0 {
				t.Fatal("no press came between the two: the test shows nothing")
			}
		})
	}
}

// The same with presses that come at any moment around the close.
func TestCloseRacesPresses(t *testing.T) {
	for name, press := range closeRacePresses {
		t.Run(name, func(t *testing.T) {
			for round := range 500 {
				rec := &downRecorder{down: map[string]bool{}}
				s := NewSafeInput(rec, "close-race")
				started, ended := make(chan struct{}), make(chan struct{})
				go func() {
					defer close(ended)
					for i := 0; s.HandleEvent(press) == nil; i++ {
						if i == round%4 {
							close(started)
						}
					}
				}()
				<-started
				s.Close()
				<-ended
				if down, _ := rec.state(); len(down) != 0 {
					t.Fatalf("round %d: %q left down", round, down)
				}
			}
		})
	}
}

// A handler that hangs in the last release does not hold up Close beyond its
// limit, and the release still lands when the handler returns.
func TestCloseIsBoundedWhenTheLastReleaseHangs(t *testing.T) {
	for range 50 {
		s, rec := newLatePress(InputEvent{Type: "key_down", Key: "x"})
		s.closeTimeout = 100 * time.Millisecond
		queueLate, block := rec.onRelease, make(chan struct{})
		rec.onRelease = func(ev InputEvent) {
			queueLate(ev)
			if ev.Key == "x" {
				<-block
			}
		}
		closed := make(chan struct{})
		go func() { defer close(closed); s.Close() }()
		select {
		case <-closed:
		case <-time.After(5 * time.Second):
			close(block)
			t.Fatal("Close waits for the handler")
		}
		_, presses := rec.state()
		down, _ := rec.state()
		close(block)
		<-s.exited
		if presses < 2 {
			continue // Close was faster than the late press
		}
		if !slices.Contains(down, "key:x") {
			t.Fatalf("down while the release hangs: %q, want x", down)
		}
		if down, _ := rec.state(); len(down) != 0 {
			t.Fatalf("%q left down", down)
		}
		return
	}
	t.Fatal("no press came between the two: the test shows nothing")
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// Closing says once what it released, and nothing when nothing was held.
func TestCloseLogsOneReleaseLine(t *testing.T) {
	var logged lockedBuffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	defer slog.SetDefault(old)
	for label, held := range map[string]int{"close-log-held": 1, "close-log-empty": 0} {
		s := NewSafeInput(&downRecorder{down: map[string]bool{}}, label)
		if held == 1 {
			_ = s.HandleEvent(InputEvent{Type: "key_down", Key: "a"})
		}
		s.Close()
		lines := 0
		for line := range strings.Lines(logged.String()) {
			if strings.Contains(line, "Released held remote input") && strings.Contains(line, label) {
				lines++
			}
		}
		if lines != held {
			t.Errorf("%s: %d release lines, want %d", label, lines, held)
		}
	}
}

// A job that slips into a queue as the worker ends, past the check for the
// close, does not run; and later ones are refused.
func TestNothingRunsAfterClose(t *testing.T) {
	s := NewSafeInput(&downRecorder{down: map[string]bool{}}, "close-race")
	s.Close()
	ran := make(chan string, 4)
	for name, q := range map[string]chan safeInputJob{"queued": s.jobs, "urgent": s.urgent} {
		q <- safeInputJob{run: func() error { ran <- name; return nil }, gen: urgentGen}
	}
	for _, urgent := range []bool{false, true} {
		err := s.submit(urgent, 0, func() error { ran <- "submitted"; return nil })
		if !errors.Is(err, errInputClosed) {
			t.Errorf("submit after Close, urgent=%v: %v, want errInputClosed", urgent, err)
		}
	}
	select {
	case name := <-ran:
		t.Fatalf("a %s job ran after Close", name)
	case <-time.After(50 * time.Millisecond):
	}
}
