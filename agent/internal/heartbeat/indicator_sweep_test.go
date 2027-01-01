package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/promptkinds"
)

// #15618: an indicator drawn through the prompt host, whose session ended
// unseen, is closed by the sweep, so it is not replayed into new helpers.
func TestSweepClosesAnIndicatorWhoseSessionIsGone(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	prompt := consentPrompt("block", 30_000)
	prompt.Mode, prompt.ShowIndicator = "notify", true
	t.Cleanup(func() { takeDesktopPrompt(remoteTestSession) })
	h.afterDesktopStart(remoteTestSession, prompt, "")
	firstShow(t, native)
	id := promptkinds.RemoteSessionPromptID(remoteTestSession)

	h.sweepSessionIndicators()
	if !h.promptHost.IsOpen(id) {
		t.Fatal("one miss must not close the indicator")
	}
	h.sweepSessionIndicators()
	if h.promptHost.IsOpen(id) {
		t.Fatal("the indicator of a gone session stayed open")
	}
	eventually(t, func() bool { return len(closeReasons(t, native)) == 1 }, "the close to reach the renderer")
}

// A running session keeps its indicator, and a miss from before it was seen
// live does not count towards closing it.
func TestSweepKeepsTheIndicatorOfALiveSession(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	prompt := consentPrompt("block", 30_000)
	prompt.Mode, prompt.ShowIndicator = "notify", true
	t.Cleanup(func() { takeDesktopPrompt(remoteTestSession) })
	h.afterDesktopStart(remoteTestSession, prompt, "")
	firstShow(t, native)
	id := promptkinds.RemoteSessionPromptID(remoteTestSession)

	h.sweepSessionIndicators() // one miss: no owner yet
	h.desktopOwners.Store(remoteTestSession, native.session.SessionID)
	for range 3 {
		h.sweepSessionIndicators()
	}
	if !h.promptHost.IsOpen(id) {
		t.Fatal("the indicator of a live session was closed")
	}
	h.desktopOwners.Delete(remoteTestSession)
	h.sweepSessionIndicators()
	if !h.promptHost.IsOpen(id) {
		t.Fatal("a miss from before the session was seen live still counted")
	}
}

// The first show waits for the session-end lock, so it cannot land between the
// sweep's check of an older record and its close.
func TestFirstShowWaitsForTheIndicatorLifecycleLock(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	prompt := consentPrompt("block", 30_000)
	prompt.Mode, prompt.ShowIndicator = "notify", true
	id := promptkinds.RemoteSessionPromptID(remoteTestSession)

	indicatorLifecycleMu.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.showSessionIndicator(remoteTestSession, prompt, "")
	}()
	select {
	case <-done:
		indicatorLifecycleMu.Unlock()
		t.Fatal("the indicator was shown without the lock")
	case <-time.After(200 * time.Millisecond):
	}
	open := h.promptHost.IsOpen(id)
	indicatorLifecycleMu.Unlock()
	if open {
		t.Fatal("the indicator opened while the lock was held")
	}
	<-done
	if !h.promptHost.IsOpen(id) {
		t.Fatal("the indicator was not shown after the lock was released")
	}
}

// A lost helper: the owner map still names a helper the broker no longer has.
func TestSweepClosesAnIndicatorWhoseHelperWasLost(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	prompt := consentPrompt("block", 30_000)
	prompt.Mode, prompt.ShowIndicator = "notify", true
	t.Cleanup(func() { takeDesktopPrompt(remoteTestSession) })
	h.afterDesktopStart(remoteTestSession, prompt, "")
	firstShow(t, native)
	h.desktopOwners.Store(remoteTestSession, "helper-that-left")

	h.sweepSessionIndicators()
	h.sweepSessionIndicators()
	if h.promptHost.IsOpen(promptkinds.RemoteSessionPromptID(remoteTestSession)) {
		t.Fatal("the indicator of a session with a lost helper stayed open")
	}
}
