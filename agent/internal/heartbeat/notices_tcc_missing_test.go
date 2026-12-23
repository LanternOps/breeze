package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
)

func factLabels(s ipc.PromptShow) []string {
	var out []string
	for _, f := range s.Facts {
		out = append(out, f.Label)
	}
	return out
}

func deniedStatus(fda, accessibility bool) ipc.TCCStatus {
	return ipc.TCCStatus{ScreenRecordingState: "denied", FullDiskAccess: fda, Accessibility: accessibility}
}

func wantLabels(t *testing.T, s ipc.PromptShow, want ...string) {
	t.Helper()
	got := factLabels(s)
	if len(got) != len(want) {
		t.Fatalf("notice lists %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("notice lists %v, want %v", got, want)
		}
	}
}

// #15070: the notice speaks while anything is missing, not only Full Disk
// Access, and first leaves macOS's own dialogs their time.
func TestTCCNoticeListsEverythingMissingAfterTheGrace(t *testing.T) {
	clock := &shiftClock{}
	probe := tccSession(t, true)
	h := noticeHeartbeatAt(t, clock, []string{"notice.info"}, probe)

	h.handleTCCNotice(probe.session, deniedStatus(false, false))
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the Full Disk Access notice")
	wantLabels(t, decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[0]), macperm.FullDiskAccess)

	clock.advance(macperm.DialogGrace + time.Second)
	h.handleTCCNotice(probe.session, deniedStatus(false, false))
	eventually(t, func() bool { return promptShows(probe) == 2 }, "the full notice")
	wantLabels(t, decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[1]), macperm.FullDiskAccess, macperm.ScreenRecording, macperm.Accessibility)

	// A reconnected helper's report does not shrink the list again.
	h.handleTCCNotice(probe.session, deniedStatus(false, false))

	// Full Disk Access granted: the notice stays, for what is left.
	h.handleTCCNotice(probe.session, deniedStatus(true, false))
	eventually(t, func() bool { return promptShows(probe) == 3 }, "the notice for the other two")
	wantLabels(t, decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[2]), macperm.ScreenRecording, macperm.Accessibility)

	h.handleTCCNotice(probe.session, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "unknown", Accessibility: true, FullDiskAccess: true})
	last := decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[2]).PromptID
	if h.promptHost.IsOpen(last) {
		t.Fatal("still open with nothing missing (an unverified Screen Recording is not a denial)")
	}
}

// Only the dialogs' two permissions are missing and still new: nothing is
// shown, and an open notice is not withdrawn, until the grace is over.
func TestTCCNoticeHoldsScreenRecordingAndAccessibilityDuringTheGrace(t *testing.T) {
	clock := &shiftClock{}
	probe := tccSession(t, true)
	h := noticeHeartbeatAt(t, clock, []string{"notice.info"}, probe)
	h.handleTCCNotice(probe.session, deniedStatus(true, false))
	assertNone(t, probe, ipc.TypePromptShow, "macOS's own dialogs come first")
	clock.advance(macperm.DialogGrace + time.Second)
	h.handleTCCNotice(probe.session, deniedStatus(true, false))
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the notice after the grace")
}

func stubMacFDA(t *testing.T, major int, known, agent bool) {
	t.Helper()
	orig := macFDA
	macFDA = macFDASources{
		applies: true,
		major:   func() (int, bool) { return major, known },
		agent:   func() bool { return agent },
	}
	t.Cleanup(func() { macFDA = orig })
}

// The agent lacks Full Disk Access while its helper has it: the notice says
// so, and is withdrawn only when both have it.
func TestTCCNoticeSeesTheAgentsOwnFullDiskAccess(t *testing.T) {
	probe := tccSession(t, true)
	h := noticeHeartbeat(t, []string{"notice.info"}, probe)
	all := ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true, FullDiskAccess: true}

	stubMacFDA(t, 15, true, false)
	h.handleTCCNotice(probe.session, all)
	eventually(t, func() bool { return promptShows(probe) == 1 }, "the notice for the agent's Full Disk Access")
	wantLabels(t, decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[0]), macperm.FullDiskAccess)

	macFDA.agent = func() bool { return true }
	h.handleTCCNotice(probe.session, all)
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptClose)) == 1 }, "the withdrawn notice")
}

// #15070: the status sent to the server. The broker's copy is not touched.
func TestReportedTCCStatusCombinesBothChecks(t *testing.T) {
	for _, tc := range []struct {
		name          string
		major         int
		helper, agent bool
		want          bool
	}{
		{"macOS 15, both", 15, true, true, true},
		{"macOS 15, only the agent", 15, false, true, false},
		{"macOS 15, only the helper", 15, true, false, false},
		{"macOS 12, the agent decides", 12, false, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stubMacFDA(t, tc.major, true, tc.agent)
			stored := &ipc.TCCStatus{FullDiskAccess: tc.helper, ScreenRecording: true}
			got := reportedTCCStatus(stored)
			if got.FullDiskAccess != tc.want || !got.ScreenRecording {
				t.Fatalf("reported %+v, want Full Disk Access %v and the rest unchanged", got, tc.want)
			}
			if stored.FullDiskAccess != tc.helper || got == stored {
				t.Fatal("the helper's stored status was changed in place")
			}
		})
	}
	if reportedTCCStatus(nil) != nil {
		t.Fatal("no helper status: nothing to report")
	}
}
