package desktop

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A control message can arrive while the session ends: pion still runs the
// callback that StopWithReason has overtaken. What such a message opens or
// engages must not outlive the session, whichever of the two goes first.

// liveSession is a session as the control handlers see it, on its first
// monitor. Stop() really tears it down.
func liveSession(t *testing.T, id string) (*Session, *fakeBackendCapturer) {
	t.Helper()
	first := &fakeBackendCapturer{}
	s := &Session{
		id:           id,
		done:         make(chan struct{}),
		isActive:     true,
		metrics:      newStreamMetrics(),
		inputHandler: NewSafeInput(&workerRecorder{}, id),
		capturer:     first,
	}
	t.Cleanup(s.Stop)
	return s, first
}

// stubMonitorOpen replaces the platform capturer of a monitor switch. open is
// called on the switching goroutine.
func stubMonitorOpen(t *testing.T, open func() ScreenCapturer) {
	t.Helper()
	prev := openDisplayCapturer
	openDisplayCapturer = func(CaptureConfig) (ScreenCapturer, error) { return open(), nil }
	t.Cleanup(func() { openDisplayCapturer = prev })
}

func wantClosedOnce(t *testing.T, name string, c *fakeBackendCapturer) {
	t.Helper()
	if n := c.closed.Load(); n != 1 {
		t.Errorf("%s capturer closed %d times, want 1", name, n)
	}
}

func waitClosed(t *testing.T, what string, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

const switchMonitorMsg = `{"type":"switch_monitor","value":1}`

func TestSwitchMonitorThenSessionEndClosesBothCapturers(t *testing.T) {
	s, first := liveSession(t, "switch-then-end")
	second := &fakeBackendCapturer{}
	stubMonitorOpen(t, func() ScreenCapturer { return second })

	s.handleControlMessage([]byte(switchMonitorMsg))
	if n := second.closed.Load(); n != 0 {
		t.Fatalf("a live session closed its new capturer (%d times)", n)
	}
	s.Stop()

	wantClosedOnce(t, "first", first)
	wantClosedOnce(t, "second", second)
}

// The session ends while the new capturer is still opening, after every check
// at the start of the message has passed.
func TestSessionEndDuringSwitchMonitorClosesTheLateCapturer(t *testing.T) {
	s, first := liveSession(t, "end-during-switch")
	second := &fakeBackendCapturer{}
	opening, ended := make(chan struct{}), make(chan struct{})
	stubMonitorOpen(t, func() ScreenCapturer {
		close(opening)
		<-ended
		return second
	})

	handled := make(chan struct{})
	go func() {
		defer close(handled)
		s.handleControlMessage([]byte(switchMonitorMsg))
	}()
	waitClosed(t, "the switch to open its capturer", opening)
	stopped := make(chan struct{})
	go func() { defer close(stopped); s.Stop() }()
	// The end of a session must not wait for a capturer that is opening: on
	// some platforms it opens only once this session has closed its own.
	waitClosed(t, "the session to end", stopped)
	close(ended)
	waitClosed(t, "the switch to return", handled)

	wantClosedOnce(t, "first", first)
	wantClosedOnce(t, "late", second)
	if s.capturerSwapped.Load() {
		t.Error("an ended session was told to use the late capturer")
	}
}

func TestSwitchMonitorRacingSessionEndLeaksNoCapturer(t *testing.T) {
	var opened []*fakeBackendCapturer
	var mu sync.Mutex
	stubMonitorOpen(t, func() ScreenCapturer {
		c := &fakeBackendCapturer{}
		mu.Lock()
		opened = append(opened, c)
		mu.Unlock()
		return c
	})
	for i := range 200 {
		s, first := liveSession(t, fmt.Sprintf("switch-race-%d", i))
		var wg sync.WaitGroup
		wg.Go(func() { s.switchMonitor(1); s.switchMonitor(0) })
		wg.Go(s.Stop)
		wg.Wait()
		wantClosedOnce(t, "first", first)
	}
	for _, c := range opened {
		wantClosedOnce(t, "switched", c)
	}
}

const blockInputMsg = `{"type":"block_local_input","value":1}`

func wantInputBlock(t *testing.T, engaged bool, refs int) {
	t.Helper()
	m := GetInputBlockManager()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.engaged != engaged || m.refCount != refs {
		t.Errorf("local input block: engaged = %v with %d holders, want %v with %d", m.engaged, m.refCount, engaged, refs)
	}
}

func TestBlockLocalInputThenSessionEndReleases(t *testing.T) {
	installStubInputBlockManager(t, true)
	s, _ := liveSession(t, "block-then-end")
	s.handleControlMessage([]byte(blockInputMsg))
	wantInputBlock(t, true, 1)
	s.Stop()
	wantInputBlock(t, false, 0)
}

// gatedBlockBackend lets the test end the session while the operating system
// is still engaging the block.
type gatedBlockBackend struct {
	*stubInputBlockBackend
	blocking, proceed chan struct{}
}

func (b *gatedBlockBackend) Block() error {
	close(b.blocking)
	<-b.proceed
	return b.stubInputBlockBackend.Block()
}

func TestSessionEndDuringBlockLocalInputReleases(t *testing.T) {
	stub := installStubInputBlockManager(t, true)
	gate := &gatedBlockBackend{stub, make(chan struct{}), make(chan struct{})}
	GetInputBlockManager().backend = gate
	s, _ := liveSession(t, "end-during-block")

	handled := make(chan struct{})
	go func() {
		defer close(handled)
		s.handleControlMessage([]byte(blockInputMsg))
	}()
	waitClosed(t, "the block to engage", gate.blocking)
	stopped := make(chan struct{})
	go func() { defer close(stopped); s.Stop() }()
	waitClosed(t, "the session to end", stopped)
	close(gate.proceed)
	waitClosed(t, "the message to be handled", handled)

	wantInputBlock(t, false, 0)
	if b, u := stub.counts(); b != 1 || u != 1 {
		t.Errorf("Block/Unblock calls = %d/%d, want 1/1", b, u)
	}
	if s.localInputBlocked.Load() {
		t.Error("the ended session still claims the block")
	}
}

// Two control channels of one session can deliver the message at the same time
// while one replaces the other. The session must still take one reference, the
// one it gives back.
func TestOverlappingBlockLocalInputTakesOneReference(t *testing.T) {
	stub := installStubInputBlockManager(t, true)
	gate := &gatedBlockBackend{stub, make(chan struct{}), make(chan struct{})}
	GetInputBlockManager().backend = gate
	s, _ := liveSession(t, "two-channels")

	var wg sync.WaitGroup
	wg.Go(func() { s.handleBlockLocalInput(true) })
	waitClosed(t, "the block to engage", gate.blocking)
	wg.Go(func() { s.handleBlockLocalInput(true) })
	// Give the second message time to get as far as it can.
	time.Sleep(50 * time.Millisecond)
	close(gate.proceed)
	wg.Wait()

	wantInputBlock(t, true, 1)
	s.Stop()
	wantInputBlock(t, false, 0)
}

// The block is counted. An ended session gives back what it took and leaves
// the block of another live session alone.
func TestLateBlockLocalInputKeepsAnotherSessionsBlock(t *testing.T) {
	stub := installStubInputBlockManager(t, true)
	other, _ := liveSession(t, "other")
	other.handleControlMessage([]byte(blockInputMsg))

	s, _ := liveSession(t, "ended")
	s.Stop()
	// Past the check at the top of handleControlMessage, as when the session
	// ended right after it.
	s.handleBlockLocalInput(true)

	wantInputBlock(t, true, 1)
	if _, u := stub.counts(); u != 0 {
		t.Errorf("the other session's block was lifted (%d Unblock calls)", u)
	}
	other.Stop()
	wantInputBlock(t, false, 0)
}

func TestBlockLocalInputRacingSessionEndIsReleased(t *testing.T) {
	installStubInputBlockManager(t, true)
	other, _ := liveSession(t, "other")
	other.handleControlMessage([]byte(blockInputMsg))
	for i := range 200 {
		s, _ := liveSession(t, fmt.Sprintf("block-race-%d", i))
		var wg sync.WaitGroup
		wg.Go(func() { s.handleBlockLocalInput(true) })
		wg.Go(s.Stop)
		wg.Wait()
	}
	wantInputBlock(t, true, 1)
}

// After the end, a control message does nothing at all. lock_workstation is
// left out: when this test fails, it would lock the machine it runs on.
func TestControlMessagesAfterTheEndDoNothing(t *testing.T) {
	stub := installStubInputBlockManager(t, true)
	var opened, sas atomic.Int32
	stubMonitorOpen(t, func() ScreenCapturer { opened.Add(1); return &fakeBackendCapturer{} })
	s, _ := liveSession(t, "ended")
	s.sasHandler = func() error { sas.Add(1); return nil }
	s.fps = 30
	s.Stop()

	for _, msg := range []string{
		switchMonitorMsg,
		blockInputMsg,
		`{"type":"send_sas"}`,
		`{"type":"set_fps","value":15}`,
		`{"type":"toggle_audio","value":1}`,
		`{"type":"set_cursor_stream","value":1}`,
		`{"type":"type_text","text":"x"}`,
	} {
		s.onViewerDataChannelMessage("control", []byte(msg))
	}

	if n := opened.Load(); n != 0 {
		t.Errorf("switch_monitor opened %d capturers", n)
	}
	if b, _ := stub.counts(); b != 0 {
		t.Errorf("block_local_input blocked the input %d times", b)
	}
	if n := sas.Load(); n != 0 {
		t.Errorf("send_sas was carried out %d times", n)
	}
	if s.fps != 30 || s.audioEnabled.Load() || s.cursorStreamEnabled.Load() || s.inputActive.Load() {
		t.Errorf("session state changed: fps %d, audio %v, cursor %v, input %v",
			s.fps, s.audioEnabled.Load(), s.cursorStreamEnabled.Load(), s.inputActive.Load())
	}
}
