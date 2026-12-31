package heartbeat

import (
	"testing"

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
