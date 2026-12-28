package desktop

import (
	"fmt"
	"log/slog"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// Bounded session teardown (#12624).
//
// Stop waits for the session's goroutines before it releases the encoder and
// the capturer, because those are COM objects the capture loop may be inside.
// That wait used to have no bound: a loop stuck in a driver call kept the stop
// from ever returning, so the API never heard that the session ended. Now the
// wait is bounded. When it expires the session is stopped in every way that
// does not touch the capture pipeline, and the pipeline is left to whichever
// goroutine is stuck in it: releasing COM objects under a running call, or
// taking the capturer's mutex a stuck call may hold, is exactly what must not
// happen. If the stuck goroutine does return, the pipeline is released then.

// Bounds on the two halves of a stop. Vars so tests can shrink them. Together
// they must stay under the shortest desktop_stop IPC wait (5s, the macOS
// handoff; the service waits 10s), or the stop is reported as failed anyway.
// Cleanup may also use what the loops left of theirs: with an input thread that
// hangs, releasing held input gives up after two waits of safeInputCloseTimeout,
// and only then is the local input block released.
var (
	sessionLoopExitBound = 3 * time.Second
	sessionCleanupBound  = 1500 * time.Millisecond
	// sessionSlowTeardownGrace is how long a teardown that outlived its bound
	// still counts as in progress. A merely slow one (an encoder that takes a
	// few seconds to close) must not get the helper replaced under it; one
	// still unfinished after this is treated as stuck.
	sessionSlowTeardownGrace = 10 * time.Second
)

// holdTeardown keeps a teardown counted as in progress until done closes or
// sessionSlowTeardownGrace passes, whichever is first.
func holdTeardown(health *captureProcessHealth, done <-chan struct{}) {
	health.beginTeardown()
	grace := sessionSlowTeardownGrace
	go rtcguard.Func("session teardown grace", func() {
		defer health.endTeardown()
		timer := time.NewTimer(grace)
		defer timer.Stop()
		select {
		case <-done:
		case <-timer.C:
		}
	})()
}

// recoverTeardownPanic logs a panic in a teardown goroutine instead of letting
// it end the process, and every other session in it.
func (s *Session) recoverTeardownPanic(what string) {
	if r := recover(); r != nil {
		buf := make([]byte, 4096)
		n := runtime.Stack(buf, false)
		slog.Error("desktop session teardown panic", "session", s.id, "in", what,
			"stage", s.currentCleanupStage(), "panic", fmt.Sprintf("%v", r), "stack", string(buf[:n]))
	}
}

// loopTracker names the session goroutines that are still running.
type loopTracker struct {
	mu      sync.Mutex
	next    int
	running map[int]trackedLoop
}

type trackedLoop struct {
	name string
	goid uint64
}

func (t *loopTracker) enter(name string) int {
	id := currentGoroutineID()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.running == nil {
		t.running = make(map[int]trackedLoop)
	}
	t.next++
	t.running[t.next] = trackedLoop{name: name, goid: id}
	return t.next
}

func (t *loopTracker) exit(token int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.running, token)
}

// describe names each running loop and the call it is in.
func (t *loopTracker) describe() string {
	t.mu.Lock()
	loops := make([]trackedLoop, 0, len(t.running))
	for _, l := range t.running {
		loops = append(loops, l)
	}
	t.mu.Unlock()
	if len(loops) == 0 {
		return "unknown"
	}
	dump := allGoroutineStacks()
	parts := make([]string, 0, len(loops))
	for _, l := range loops {
		if stage := goroutineStage(dump, l.goid); stage != "" {
			parts = append(parts, fmt.Sprintf("%s [%s]", l.name, stage))
		} else {
			parts = append(parts, l.name)
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "; ")
}

// runLoop runs fn as one of the session's goroutines: stop waits for it, and
// names it if it does not exit.
func (s *Session) runLoop(name string, fn func()) {
	s.wg.Go(rtcguard.Func(name, func() {
		token := s.loops.enter(name)
		defer s.loops.exit(token)
		fn()
	}))
}

// setCleanupStage records what cleanup is doing, for the stuck-cleanup Warn.
func (s *Session) setCleanupStage(stage string) { s.cleanupStage.Store(&stage) }

func (s *Session) currentCleanupStage() string {
	if p := s.cleanupStage.Load(); p != nil {
		return *p
	}
	return "unknown"
}

// teardown waits for the session's goroutines and releases what it holds, in
// bounded time. Called once, from StopWithReason.
func (s *Session) teardown() {
	health := captureHealth
	health.beginTeardown()
	defer health.endTeardown()

	loopsDone := make(chan struct{})
	go rtcguard.Func("session goroutines wait", func() {
		s.wg.Wait()
		close(loopsDone)
	})()
	// Close the peer connection early to unblock any RTCP reads. Off this
	// goroutine: pion waits for its callbacks, and one may be waiting on the
	// goroutine that is stuck.
	peerDone := make(chan struct{})
	go rtcguard.Func("peer connection close", func() {
		defer close(peerDone)
		defer s.recoverTeardownPanic("peer connection close")
		if s.peerConn != nil {
			_ = s.peerConn.Close()
		}
	})()

	deadline := time.Now().Add(sessionLoopExitBound + sessionCleanupBound)
	timer := time.NewTimer(sessionLoopExitBound)
	defer timer.Stop()
	for _, done := range []<-chan struct{}{peerDone, loopsDone} {
		select {
		case <-done:
		case <-timer.C:
			timer.Reset(0)
		}
	}

	if isClosed(loopsDone) {
		if !isClosed(peerDone) {
			slog.Warn("Desktop session stop: peer connection close is stuck; continuing",
				"session", s.id, "waited", sessionLoopExitBound.String())
		}
		s.cleanupBounded(health, true, deadline)
		return
	}

	stuck := s.loops.describe()
	slog.Warn("Desktop session stop timed out; abandoning its capture pipeline",
		"session", s.id, "stuck", stuck, "waited", sessionLoopExitBound.String())
	health.noteAbandoned(s, stuck)
	holdTeardown(health, loopsDone)
	s.cleanupBounded(health, false, deadline)
	go rtcguard.Func("late pipeline release", func() {
		defer s.recoverTeardownPanic("late pipeline release")
		<-loopsDone
		s.releasePipeline()
		if s.pipelineReleased.Load() {
			health.clearAbandoned(s)
			slog.Info("Stuck desktop session loop exited; its capture pipeline is released", "session", s.id)
		}
	})()
}

// cleanupBounded runs doCleanup off this goroutine and waits for it until
// deadline, but at least sessionCleanupBound. A cleanup that is stuck before the pipeline is
// released leaves the process holding it.
func (s *Session) cleanupBounded(health *captureProcessHealth, releasePipeline bool, deadline time.Time) {
	bound := max(time.Until(deadline), sessionCleanupBound)
	done := make(chan struct{})
	go rtcguard.Func("session cleanup", func() {
		defer close(done)
		defer s.recoverTeardownPanic("cleanup")
		s.cleanup(releasePipeline)
	})()

	timer := time.NewTimer(bound)
	defer timer.Stop()
	select {
	case <-done:
		if releasePipeline && !s.pipelineReleased.Load() {
			// Cleanup panicked part-way: what it left held is unknown.
			stage := "cleanup panic: " + s.currentCleanupStage()
			slog.Warn("Desktop session cleanup failed before releasing capture; this process may no longer capture with DXGI",
				"session", s.id, "stuck", stage)
			health.noteAbandoned(s, stage)
		}
		return
	case <-timer.C:
	}

	stage := s.currentCleanupStage()
	slog.Warn("Desktop session cleanup is stuck; reporting the session stopped without it",
		"session", s.id, "stuck", stage, "waited", bound.Round(time.Millisecond).String())
	if !releasePipeline || s.pipelineReleased.Load() {
		return
	}
	health.noteAbandoned(s, "cleanup: "+stage)
	holdTeardown(health, done)
	go rtcguard.Func("late cleanup watch", func() {
		<-done
		if s.pipelineReleased.Load() {
			health.clearAbandoned(s)
			slog.Info("Stuck desktop session cleanup finished; its capture pipeline is released", "session", s.id)
		}
	})()
}

// peerEnded handles the end of session's peer connection: it stops the session
// and reports the stop by its id.
//
// Session ids are reused when a viewer reconnects, and closing a peer may
// outlast the stop that started it, so this may run when the id already belongs
// to a newer session, or to one that StartSession is still building. Then
// nothing is stopped or reported: either would end the new session. A session
// that was taken out of the manager by whoever stopped it is still reported
// here (watchSessionBackend leaves that to this callback).
func (m *SessionManager) peerEnded(sessionID string, session *Session) {
	m.mu.Lock()
	own := m.sessions[sessionID] == session
	if own {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	if own {
		session.Stop()
		m.notifyActivity()
	}

	// Asked only now: the stop may have taken seconds.
	m.mu.RLock()
	taken := m.sessions[sessionID] != nil || m.starting == sessionID
	m.mu.RUnlock()
	if taken {
		slog.Info("Desktop peer connection ended after its session was replaced; not reported",
			"session", sessionID)
		return
	}
	if m.OnSessionStopped != nil {
		// #5300: carries the no-video watchdog's swallowed capture error
		// through, when StopWithReason closed the peer connection.
		go rtcguard.Func2("session stopped report", m.OnSessionStopped)(sessionID, session.LastStopReason())
	}
}

func isClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// releasePipeline closes the encoder, every capturer and the backend session.
// Only when no goroutine of the session can still be inside them.
func (s *Session) releasePipeline() {
	s.pipelineOnce.Do(func() {
		s.dropKeptFrame() // the capture loop has ended
		s.setCleanupStage("close encoder")
		if enc := s.encoder.Load(); enc != nil {
			if err := enc.Close(); err != nil {
				slog.Warn("Failed to close the video encoder", "session", s.id, "error", err.Error())
			}
		}
		// A monitor switch may still be opening its capturer. Do not wait for
		// it: on some platforms it opens only once this one is closed.
		// From here on it closes its own and leaves s.capturer alone.
		s.mu.Lock()
		s.capturersReleased = true
		old, current := s.oldCapturers, s.capturer
		s.oldCapturers = nil
		s.mu.Unlock()
		s.setCleanupStage("close capturer")
		for _, oc := range old {
			if err := oc.Close(); err != nil {
				slog.Warn("Failed to close a replaced screen capturer", "session", s.id, "error", err.Error())
			}
		}
		if current != nil {
			if err := current.Close(); err != nil {
				slog.Warn("Failed to close the screen capturer", "session", s.id, "error", err.Error())
			}
		}
		// The backend session owns the capturer and the input sink; it is
		// released after both are done with.
		s.setCleanupStage("close capture session")
		if s.backend != nil {
			if err := s.backend.Close(); err != nil {
				slog.Warn("Failed to close the capture session", "session", s.id, "error", err.Error())
			}
		}
		s.pipelineReleased.Store(true)
	})
}

// installCapturer gives a starting session its capturer. If the session was
// stopped while the capturer was being opened, nothing would ever close it:
// it is closed here and false is returned.
func (s *Session) installCapturer(c ScreenCapturer) bool {
	s.mu.Lock()
	closed := s.capturersReleased
	if !closed {
		s.capturer = c
	}
	s.mu.Unlock()
	if closed {
		if err := c.Close(); err != nil {
			slog.Warn("Failed to close capturer opened for an ended session", "session", s.id, "error", err.Error())
		}
	}
	return !closed
}
