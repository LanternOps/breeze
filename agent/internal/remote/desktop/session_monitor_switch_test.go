package desktop

import (
	"errors"
	"image"
	"sync"
	"testing"
	"time"
)

// slotCapturer stands in for a macOS capturer: it holds the process's one
// capture slot from open until Close, as darwinCaptureMu does.
type slotCapturer struct {
	slot    *sync.Mutex
	display int
	once    sync.Once
}

func (c *slotCapturer) Capture() (*image.RGBA, error)                     { return nil, nil }
func (c *slotCapturer) CaptureRegion(_, _, _, _ int) (*image.RGBA, error) { return nil, nil }
func (c *slotCapturer) GetScreenBounds() (int, int, error)                { return 1920, 1080, nil }
func (c *slotCapturer) Close() error                                      { c.once.Do(c.slot.Unlock); return nil }
func (c *slotCapturer) holdsExclusiveCapture()                            {}

// switchWithin runs switchMonitor(index) and fails the test if it has not
// returned within a second.
func switchWithin(t *testing.T, s *Session, index int) {
	t.Helper()
	done := make(chan struct{})
	go func() { s.switchMonitor(index); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatalf("switchMonitor(%d) hung waiting for the capture slot the old capturer holds", index)
	}
}

func TestSwitchMonitor_ExclusiveCapturerSwitchesRepeatedly(t *testing.T) {
	slot := &sync.Mutex{}
	failDisplay := -1
	orig := openDisplayCapturer
	openDisplayCapturer = func(cfg CaptureConfig) (ScreenCapturer, error) {
		slot.Lock()
		if cfg.DisplayIndex == failDisplay {
			slot.Unlock()
			return nil, errors.New("display gone")
		}
		return &slotCapturer{slot: slot, display: cfg.DisplayIndex}, nil
	}
	t.Cleanup(func() { openDisplayCapturer = orig })

	slot.Lock()
	first := &slotCapturer{slot: slot}
	s := newTestSession("mac-switch")
	s.capturer = first
	t.Cleanup(func() { _ = s.capturer.Close() })

	for _, index := range []int{1, 0, 1} {
		switchWithin(t, s, index)
		if got := s.currentDisplayIndex(); got != index {
			t.Fatalf("display after switch = %d, want %d", got, index)
		}
		if got := s.capturer.(*slotCapturer).display; got != index {
			t.Fatalf("capturer display = %d, want %d", got, index)
		}
	}

	// A failed open has already given up the old capturer: the session
	// reopens its display instead of being left with a closed capturer.
	failDisplay = 0
	switchWithin(t, s, 0)
	if got := s.currentDisplayIndex(); got != 1 {
		t.Fatalf("display after a failed switch = %d, want 1", got)
	}
	if got := s.capturer.(*slotCapturer).display; got != 1 {
		t.Fatalf("capturer display after a failed switch = %d, want 1", got)
	}
}
