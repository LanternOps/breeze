package desktop

import (
	"errors"
	"image"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #12624: a screenshot taken before the capture loop has started must not wait
// for ever on a driver call that hangs, nor keep the loop from starting, and
// no other goroutine may capture while that call runs.

func shortScreenshotTimeout(t *testing.T, d time.Duration) {
	t.Helper()
	prev := screenshotRequestTimeout
	screenshotRequestTimeout = d
	t.Cleanup(func() { screenshotRequestTimeout = prev })
}

// hungCapturer blocks the first Capture until release is called.
func hungCapturer(t *testing.T) (cap *heldFrameCapturer, release func()) {
	t.Helper()
	cap = newHeldFrameCapturer(false, false)
	cap.gate, cap.entered = make(chan struct{}), make(chan struct{}, 1)
	var once atomic.Bool
	release = func() {
		if !once.Swap(true) {
			close(cap.gate)
		}
	}
	t.Cleanup(release)
	return cap, release
}

func outcomeWithin(t *testing.T, limit time.Duration, out <-chan shotOutcome) shotOutcome {
	t.Helper()
	select {
	case o := <-out:
		return o
	case <-time.After(limit):
		t.Fatalf("CaptureScreenshot did not return within %s", limit)
		return shotOutcome{}
	}
}

func TestScreenshotBeforeLoop_HungCaptureIsBounded(t *testing.T) {
	shortScreenshotTimeout(t, 50*time.Millisecond)
	cap, release := hungCapturer(t)
	m, s := newLoopTestSession(t, cap, &stubEncoder{})

	first := captureAsync(m)
	<-cap.entered
	second := captureAsync(m)
	for _, out := range []<-chan shotOutcome{first, second} {
		if o := outcomeWithin(t, 2*time.Second, out); !errors.Is(o.err, errScreenshotTimeout) {
			t.Fatalf("err = %v, want errScreenshotTimeout", o.err)
		}
	}

	stop, exited := runLoop(t, s)
	waitForShot(t, "the loop to start", s.screenshots.loopRunning)
	time.Sleep(50 * time.Millisecond)
	if n := cap.captures.Load(); n != 1 {
		t.Fatalf("captures = %d while the first one hangs, want 1", n)
	}
	stop() // fatal if the loop does not exit while the capture hangs
	<-exited
	release()
}

func TestScreenshotBeforeLoop_LoopCapturesOnceTheHangEnds(t *testing.T) {
	shortScreenshotTimeout(t, 50*time.Millisecond)
	cap, release := hungCapturer(t)
	m, s := newLoopTestSession(t, cap, &stubEncoder{})
	t.Cleanup(s.wg.Wait)
	if o := outcomeWithin(t, 2*time.Second, captureAsync(m)); !errors.Is(o.err, errScreenshotTimeout) {
		t.Fatalf("err = %v, want errScreenshotTimeout", o.err)
	}
	screenshotRequestTimeout = 10 * time.Second // the loop reads it from here on
	stop, _ := runLoop(t, s)
	defer stop()
	waitForShot(t, "the loop to start", s.screenshots.loopRunning)
	waiting := captureAsync(m)
	waitForShot(t, "the request to queue", func() bool { return pendingCount(s) > 0 })
	release()
	if o := outcomeWithin(t, 5*time.Second, waiting); o.err != nil || o.img == nil {
		t.Fatalf("screenshot after the hang = (%v, %v), want a frame", o.img, o.err)
	}
	waitForShot(t, "the stream to capture", func() bool { return cap.captures.Load() > 2 })
	if n := cap.offThread.Load(); n != 0 {
		t.Errorf("%d captures off the loop's goroutine after it started", n)
	}
}

// Callers that come together before the loop starts are served in turn.
func TestScreenshotBeforeLoop_CallersAreServedInTurn(t *testing.T) {
	longScreenshotTimeout(t)
	cap, release := hungCapturer(t)
	m, s := newLoopTestSession(t, cap, &stubEncoder{})
	first := captureAsync(m)
	<-cap.entered
	second := captureAsync(m)
	time.Sleep(30 * time.Millisecond)
	if n := cap.captures.Load(); n != 1 {
		t.Fatalf("captures = %d, want 1 at a time", n)
	}
	release()
	for _, out := range []<-chan shotOutcome{first, second} {
		if o := outcomeWithin(t, 5*time.Second, out); o.err != nil || o.img == nil {
			t.Fatalf("screenshot = (%v, %v), want a frame", o.img, o.err)
		}
	}
	if s.screenshots.loopRunning() || pendingCount(s) != 0 {
		t.Error("the queue is not back at rest")
	}
}

// A capturer that panics fails the screenshot, not the helper.
func TestScreenshotBeforeLoop_PanicIsAnError(t *testing.T) {
	longScreenshotTimeout(t)
	cap := newHeldFrameCapturer(false, false)
	m, _ := newLoopTestSession(t, cap, &stubEncoder{})
	cap.panicNow.Store(true)
	o := outcomeWithin(t, 5*time.Second, captureAsync(m))
	if o.err == nil || errors.Is(o.err, ErrNoActiveSession) {
		t.Fatalf("err = %v, want a capture failure", o.err)
	}
	if o := outcomeWithin(t, 5*time.Second, captureAsync(m)); o.err != nil {
		t.Fatalf("the next screenshot: %v", o.err)
	}
}

// closeOrderCapturer records a Close that comes while Capture runs.
type closeOrderCapturer struct {
	staticTestCapturer
	entered, release chan struct{}
	inside           atomic.Bool
	closedInside     atomic.Bool
	closed           atomic.Bool
}

func (c *closeOrderCapturer) Capture() (*image.RGBA, error) {
	c.inside.Store(true)
	defer c.inside.Store(false)
	c.entered <- struct{}{}
	<-c.release
	return image.NewRGBA(image.Rect(0, 0, 4, 4)), nil
}

func (c *closeOrderCapturer) Close() error {
	c.closedInside.Store(c.inside.Load())
	c.closed.Store(true)
	return nil
}

// The capture runs on a goroutine of its own now, so a stop has to wait for it
// like for the capture loop before it closes the capturer.
func TestScreenshotBeforeLoop_StopDoesNotCloseTheCapturerUnderIt(t *testing.T) {
	longScreenshotTimeout(t)
	cap := &closeOrderCapturer{entered: make(chan struct{}, 1), release: make(chan struct{})}
	s := newTestSession("shot")
	s.capturer = cap
	m := &SessionManager{sessions: map[string]*Session{s.id: s}}
	out := captureAsync(m)
	<-cap.entered
	stopped := make(chan struct{})
	go func() { m.StopSession(s.id); close(stopped) }()
	if o := outcomeWithin(t, 2*time.Second, out); !errors.Is(o.err, errScreenshotSessionStopped) {
		t.Errorf("err = %v, want errScreenshotSessionStopped at once", o.err)
	}
	time.Sleep(30 * time.Millisecond)
	if cap.closed.Load() {
		t.Error("the capturer was closed while a capture ran in it")
	}
	close(cap.release)
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the stop did not return")
	}
	if !cap.closed.Load() || cap.closedInside.Load() {
		t.Errorf("closed = %v, during a capture = %v", cap.closed.Load(), cap.closedInside.Load())
	}
}

// StartSession probes the capturer after it has published the session. A
// screenshot must not capture beside the probe: it waits for its turn.
func TestScreenshotDuringTheStart_WaitsForTheProbe(t *testing.T) {
	longScreenshotTimeout(t)
	cap := newHeldFrameCapturer(false, false)
	m, s := newLoopTestSession(t, cap, &stubEncoder{})
	s.screenshots.hold()
	out := captureAsync(m)
	waitForShot(t, "the request to queue", func() bool { return pendingCount(s) == 1 })
	time.Sleep(30 * time.Millisecond)
	if n := cap.captures.Load(); n != 0 {
		t.Fatalf("captures = %d beside the start's probe, want none", n)
	}
	s.allowScreenshots()
	if o := outcomeWithin(t, 5*time.Second, out); o.err != nil || o.img == nil {
		t.Fatalf("screenshot after the probe = (%v, %v), want a frame", o.img, o.err)
	}
}

func TestScreenshotDuringTheStart_AFailedStartEndsIt(t *testing.T) {
	longScreenshotTimeout(t)
	cap := newHeldFrameCapturer(false, false)
	m, s := newLoopTestSession(t, cap, &stubEncoder{})
	s.screenshots.hold()
	out := captureAsync(m)
	waitForShot(t, "the request to queue", func() bool { return pendingCount(s) == 1 })
	close(s.done)
	if o := outcomeWithin(t, 2*time.Second, out); !errors.Is(o.err, errScreenshotSessionStopped) {
		t.Fatalf("err = %v, want errScreenshotSessionStopped", o.err)
	}
}

// StartSession needs a real peer and display, so its order is read here.
func TestStartSession_HoldsScreenshotsWhileItUsesTheCapturer(t *testing.T) {
	src, err := os.ReadFile("session_webrtc.go")
	if err != nil {
		t.Fatal(err)
	}
	start := string(src)
	start = start[strings.Index(start, "func (m *SessionManager) StartSession("):]
	hold := strings.Index(start, "session.screenshots.hold()")
	published := strings.Index(start, "m.sessions[sessionID] = session")
	allow := strings.Index(start, "session.allowScreenshots()")
	if hold < 0 || hold > published {
		t.Error("StartSession must hold screenshots before it publishes the session")
	}
	if allow < 0 || allow < strings.LastIndex(start, "capturer.(") || allow < strings.LastIndex(start, "probeCapture(") {
		t.Error("StartSession must allow screenshots only after its last use of the capturer")
	}
	stream, err := os.ReadFile("session_stream.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stream), "s.capturer.GetScreenBounds()") {
		t.Error("startStreaming must not ask the capturer: a hung capture would hold up the start")
	}
}
