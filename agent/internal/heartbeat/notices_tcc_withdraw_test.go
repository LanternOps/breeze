package heartbeat

import (
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func allGrantedStatus() ipc.TCCStatus {
	return ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true, FullDiskAccess: true}
}

// report is what the broker does with a helper's tcc_status.
func report(h *Heartbeat, p *helperProbe, st ipc.TCCStatus) {
	p.session.SetTCCStatus(&st)
	h.handleTCCNotice(p.session, st)
}

// #15070: breeze-agent gets Full Disk Access last. The helper, which has
// everything, reports hourly; the next heartbeat withdraws the notice.
func TestHeartbeatWithdrawsThePermissionNotice(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	stubMacFDA(t, 15, true, false)
	report(h, probe, allGrantedStatus())
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the notice")
	id := decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[0]).PromptID

	h.tccStatusForHeartbeat()
	assertNone(t, probe, ipc.TypePromptClose, "the agent still lacks Full Disk Access")

	macFDA.agent = func() bool { return true }
	h.tccStatusForHeartbeat()
	eventually(t, func() bool { return !h.promptHost.IsOpen(id) }, "the withdrawn notice")
	if _, open := h.tccNotices.get(noticeOwner(probe.session).Key()); open {
		t.Fatal("the withdrawn notice is still remembered as open")
	}
}

// The heartbeat never shows a notice.
func TestHeartbeatNeverShowsThePermissionNotice(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	stubMacFDA(t, 15, true, false)
	st := allGrantedStatus()
	probe.session.SetTCCStatus(&st)
	h.tccStatusForHeartbeat()
	assertNone(t, probe, ipc.TypePromptShow, "a heartbeat")
	assertNone(t, probe, ipc.TypeNotify, "a heartbeat")
}

// Two signed-in people: the status the heartbeat reads is one person's, and
// only that person's notice goes.
func TestHeartbeatWithdrawsOnlyTheNoticeOfTheStatusItRead(t *testing.T) {
	dana := tccSession(t, true)
	sam := noticeProbe(t, "sam", 502, true)
	sam.session.AllowedScopes = append(sam.session.AllowedScopes, "desktop")
	sam.session.SetAgentHandlesTCCNoticeForTest(true)
	dana.session.SetCapabilities(&ipc.Capabilities{CanCapture: true}) // the preferred desktop session
	h := noticeHeartbeat(t, []string{"notice.info"}, dana, sam)
	report(h, dana, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true})
	h.tccDialogsSince.since(noticeOwner(sam.session).Key(), time.Now().Add(-time.Hour))
	report(h, sam, deniedStatus(false, false))
	eventually(t, func() bool { return promptShows(dana) == 1 && promptShows(sam) == 1 }, "a notice each")

	granted := allGrantedStatus()
	dana.session.SetTCCStatus(&granted)
	h.tccStatusForHeartbeat()
	eventually(t, func() bool { return len(envelopesOf(dana, ipc.TypePromptClose)) == 1 }, "the withdrawn notice")
	assertNone(t, sam, ipc.TypePromptClose, "a notice whose person still misses Full Disk Access")
}

// Two people who miss the same permissions share a notice id, and only the
// first has it on screen. The second one's grant must not take it away.
func TestHeartbeatKeepsANoticeAnotherPersonHasOnScreen(t *testing.T) {
	dana := tccSession(t, true)
	sam := noticeProbe(t, "sam", 502, true)
	sam.session.AllowedScopes = append(sam.session.AllowedScopes, "desktop")
	sam.session.SetAgentHandlesTCCNoticeForTest(true)
	sam.session.SetCapabilities(&ipc.Capabilities{CanCapture: true}) // the preferred desktop session
	h := noticeHeartbeat(t, []string{"notice.info"}, dana, sam)
	missing := ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true}
	report(h, dana, missing)
	report(h, sam, missing)
	eventually(t, func() bool { return promptShows(dana) == 1 }, "the first person's notice")
	id := decodeShow(t, envelopesOf(dana, ipc.TypePromptShow)[0]).PromptID

	granted := allGrantedStatus()
	sam.session.SetTCCStatus(&granted)
	h.tccStatusForHeartbeat()
	eventually(t, func() bool { _, open := h.tccNotices.get(noticeOwner(sam.session).Key()); return !open }, "the second person's settled state")
	assertNone(t, dana, ipc.TypePromptClose, "the first person still misses Full Disk Access")
	if !h.promptHost.IsOpen(id) {
		t.Fatal("the first person's notice was closed")
	}

	dana.session.SetTCCStatus(&granted)
	h.withdrawTCCNotice(dana.session)
	eventually(t, func() bool { return len(envelopesOf(dana, ipc.TypePromptClose)) == 1 }, "the first person's own withdrawal")
}

// A report that arrives after the heartbeat read the status wins: what it
// says is missing stays on screen.
func TestHeartbeatDoesNotWithdrawWhatANewerReportShowed(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	st := allGrantedStatus()
	probe.session.SetTCCStatus(&st)
	// The heartbeat has read "nothing missing"; then the report lands.
	missing := ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true}
	report(h, probe, missing)
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the notice")
	h.withdrawTCCNotice(probe.session)
	assertNone(t, probe, ipc.TypePromptClose, "a notice for a newer report")
}

// While a report is being handled the heartbeat leaves the notice to it, and
// does not wait: a helper that takes no messages must not delay a heartbeat.
func TestHeartbeatDoesNotWaitForAReportBeingHandled(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	report(h, probe, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true})
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the notice")
	st := allGrantedStatus()
	probe.session.SetTCCStatus(&st)

	h.tccNoticeMu.Lock()
	done := make(chan struct{})
	go func() { h.tccStatusForHeartbeat(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the heartbeat waited")
	}
	assertNone(t, probe, ipc.TypePromptClose, "a report is being handled")
	h.tccNoticeMu.Unlock()
	h.tccStatusForHeartbeat()
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptClose)) == 1 }, "the next heartbeat's withdrawal")
}

// Reports and heartbeats at once, under the race detector: the end state is
// that of the last report.
func TestPermissionNoticeReportsAndHeartbeatsConcurrently(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	missing := ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 50 {
			report(h, probe, allGrantedStatus())
			report(h, probe, missing)
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			h.tccStatusForHeartbeat()
		}
	}()
	wg.Wait()
	time.Sleep(100 * time.Millisecond)
	slot, ok := h.tccNotices.get(noticeOwner(probe.session).Key())
	if !ok || !h.promptHost.IsOpen(slot.id) {
		t.Fatal("the last report's notice is not open")
	}
}
