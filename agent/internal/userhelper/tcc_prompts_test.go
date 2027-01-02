package userhelper

import (
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// fakeMac stands in for macOS and the person at it. The clock is minutes from
// a helper start; the loop is driven tick by tick.
type fakeMac struct {
	t       *testing.T
	now     time.Time
	st      ipc.TCCStatus
	markers tccMarkers
	store   tccRestartStore
	fresh   tccRestartStore // the restarts for a fresh reading
	guard   selfRestartGuard

	srAsked, axAsked []time.Time
	dialogs          [][]string
	toasts           []string
}

func newFakeMac(t *testing.T, st ipc.TCCStatus) *fakeMac {
	t.Helper()
	dir := t.TempDir()
	m := &fakeMac{
		t: t, now: time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC), st: st,
		store: &memRestartStore{}, fresh: &memRestartStore{},
		markers: tccMarkers{
			dialogShown:     filepath.Join(dir, "tcc-prompted"),
			screenRecording: filepath.Join(dir, "screen-recording-requested"),
			accessibility:   filepath.Join(dir, "accessibility-requested"),
		},
	}
	restore := stubScreenRecordingFns(t, desktop.CaptureAccessReport{}, func() bool {
		m.srAsked = append(m.srAsked, m.now)
		return false
	})
	captureAccessFn = func(string) desktop.CaptureAccessReport {
		return accessReport(m.st.ScreenRecording && m.st.ScreenRecordingState == "granted", m.st.ScreenRecordingState == "unknown")
	}
	origRead, origAX, origDialog, origNotify := readTCCStatusFn, requestAccessibilityFn, showTCCDialogFn, tccNotifyFn
	origDiag, origStarted := tccDiagnoseFn, helperStartedAt
	// Otherwise every simulated check on a Mac would diagnose the real one.
	tccDiagnoseFn = func([]tccdiag.Service) tccdiag.Diagnosis {
		return tccdiag.Diagnosis{Verdict: tccdiag.VerdictNotGranted}
	}
	readTCCStatusFn = func(string, bool) *ipc.TCCStatus { cp := m.st; return &cp }
	requestAccessibilityFn = func() bool { m.axAsked = append(m.axAsked, m.now); return m.st.Accessibility }
	showTCCDialogFn = func(missing []string) { m.dialogs = append(m.dialogs, missing) }
	tccNotifyFn = func(r ipc.NotifyRequest) bool { m.toasts = append(m.toasts, r.Title+": "+r.Body); return true }
	t.Cleanup(func() {
		restore()
		readTCCStatusFn, requestAccessibilityFn, showTCCDialogFn, tccNotifyFn = origRead, origAX, origDialog, origNotify
		tccDiagnoseFn, helperStartedAt = origDiag, origStarted
		setAccessibilityPromptedForTest(false)
		permissionDialogShown.Store(false)
	})
	return m
}

func setAccessibilityPromptedForTest(v bool) {
	accessibilityPromptedMu.Lock()
	accessibilityPrompted = v
	accessibilityPromptedMu.Unlock()
}

// start is a new helper process of the given kind.
func (m *fakeMac) start(kind string, agentHandlesNotice bool) *tccCheckLoop {
	m.t.Helper()
	setAccessibilityPromptedForTest(false)
	permissionDialogShown.Store(false)
	helperStartedAt = m.now
	return m.connect(kind, agentHandlesNotice)
}

// connect is the loop of a new connection in the running process.
func (m *fakeMac) connect(kind string, agentHandlesNotice bool) *tccCheckLoop {
	m.t.Helper()
	helperEnd, agentEnd := net.Pipe()
	m.t.Cleanup(func() { _ = helperEnd.Close(); _ = agentEnd.Close() })
	agent := ipc.NewConn(agentEnd)
	go func() {
		for {
			if _, err := agent.Recv(); err != nil {
				return
			}
		}
	}()
	return startTCCLoop(ipc.NewConn(helperEnd), tccLoopPolicyFor(kind, agentHandlesNotice), ipc.DesktopContextUserSession,
		m.store, m.fresh, m.guard, m.markers, func() time.Time { return m.now })
}

func (m *fakeMac) startDesktop() *tccCheckLoop { return m.start(ipc.HelperBinaryDesktopHelper, false) }

// run checks now and then every step until d has passed.
func (m *fakeMac) run(l *tccCheckLoop, d, step time.Duration) {
	end := m.now.Add(d)
	for {
		l.check()
		if !m.now.Add(step).Before(end) {
			m.now = end
			return
		}
		m.now = m.now.Add(step)
	}
}

func denied() ipc.TCCStatus { return ipc.TCCStatus{ScreenRecordingState: "denied"} }

// #15070: macOS shows one permission dialog of a process at a time and drops
// a second request. The Accessibility request must not share the moment of
// the Screen Recording one, and must be made at a later check.
func TestAccessibilityIsAskedAfterScreenRecordingNotWithIt(t *testing.T) {
	m := newFakeMac(t, denied())
	l := m.startDesktop()
	l.check()
	if len(m.srAsked) != 1 || len(m.axAsked) != 0 {
		t.Fatalf("first moment: Screen Recording asked %d times, Accessibility %d; want 1 and 0", len(m.srAsked), len(m.axAsked))
	}
	m.now = m.now.Add(tccFastCheckInterval)
	l.check()
	if len(m.axAsked) != 1 {
		t.Fatalf("Accessibility asked %d times at the next check, want 1", len(m.axAsked))
	}
}

// With no Screen Recording request in the way there is nothing to wait for.
func TestAccessibilityIsAskedAtOnceWhenScreenRecordingWasNot(t *testing.T) {
	for name, st := range map[string]ipc.TCCStatus{
		"Screen Recording granted":    {ScreenRecording: true, ScreenRecordingState: "granted"},
		"Screen Recording unverified": {ScreenRecording: true, ScreenRecordingState: "unknown"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newFakeMac(t, st)
			m.startDesktop().check()
			if len(m.srAsked) != 0 || len(m.axAsked) != 1 {
				t.Fatalf("asked Screen Recording %d, Accessibility %d; want 0 and 1", len(m.srAsked), len(m.axAsked))
			}
		})
	}
}

// A respawned helper finds its predecessor's Screen Recording dialog on
// screen: the marker, not this process, knows when it was raised.
func TestAccessibilityWaitsForAnEarlierProcessesScreenRecordingDialog(t *testing.T) {
	m := newFakeMac(t, denied())
	m.startDesktop()
	m.now = m.now.Add(10 * time.Second)
	m.startDesktop().check()
	if len(m.srAsked) != 1 || len(m.axAsked) != 0 {
		t.Fatalf("Screen Recording asked %d, Accessibility %d; want 1 and 0", len(m.srAsked), len(m.axAsked))
	}
}

// The same when that marker could not be written.
func TestAccessibilityWaitsEvenWhenTheScreenRecordingMarkerIsUnwritable(t *testing.T) {
	m := newFakeMac(t, denied())
	m.markers.screenRecording = filepath.Join(t.TempDir(), "gone", "marker")
	m.startDesktop().check()
	if len(m.srAsked) != 1 || len(m.axAsked) != 0 {
		t.Fatalf("Screen Recording asked %d, Accessibility %d; want 1 and 0", len(m.srAsked), len(m.axAsked))
	}
}

func TestAccessibilityRequestsAreBounded(t *testing.T) {
	m := newFakeMac(t, denied())
	l := m.startDesktop()
	m.run(l, 30*time.Minute, tccFastCheckInterval)
	if n := len(m.axAsked); n != accessibilityBurstTries {
		t.Fatalf("asked %d times in the first half hour, want %d", n, accessibilityBurstTries)
	}
	for i := 1; i < len(m.axAsked); i++ {
		if gap := m.axAsked[i].Sub(m.axAsked[i-1]); gap < accessibilityRetryGap {
			t.Fatalf("two requests %s apart, want at least %s", gap, accessibilityRetryGap)
		}
	}

	// Then once a day, however often it checks.
	m.run(l, 72*time.Hour, tccCheckInterval)
	daily := m.axAsked[accessibilityBurstTries:]
	if len(daily) < 2 || len(daily) > 3 {
		t.Fatalf("asked %d times in the next three days, want one a day", len(daily))
	}
	for i := accessibilityBurstTries; i < len(m.axAsked); i++ {
		if gap := m.axAsked[i].Sub(m.axAsked[i-1]); gap < accessibilityRequestInterval {
			t.Fatalf("two requests %s apart, want at least a day", gap)
		}
	}
}

// The bound is per user, not per process: a respawning helper (#4194) does
// not start the tries again.
func TestAccessibilityBoundSurvivesRespawns(t *testing.T) {
	m := newFakeMac(t, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", FullDiskAccess: true})
	for range 24 * 60 {
		m.startDesktop().check()
		m.now = m.now.Add(time.Minute)
	}
	if n := len(m.axAsked); n != accessibilityBurstTries {
		t.Fatalf("asked %d times in a day of respawns, want %d", n, accessibilityBurstTries)
	}
}

// Without a usable record the limits cannot be kept: one request per process.
func TestAccessibilityAskedOncePerProcessWithoutARecord(t *testing.T) {
	m := newFakeMac(t, denied())
	m.markers.accessibility = filepath.Join(t.TempDir(), "gone", "marker")
	m.run(m.startDesktop(), 48*time.Hour, 2*time.Minute)
	if len(m.axAsked) != 1 {
		t.Fatalf("asked %d times, want 1", len(m.axAsked))
	}
}

// A damaged record, or one from a clock that was ahead, neither blocks the
// request for good nor lifts the bound.
func TestAccessibilityRecordThatCannotBeTrustedIsReplaced(t *testing.T) {
	for name, body := range map[string]string{
		"garbage":     "not-a-time\n",
		"from future": "2031-01-01T00:00:00Z\n2031-01-01T00:10:00Z\n2031-01-01T00:20:00Z\n",
	} {
		t.Run(name, func(t *testing.T) {
			m := newFakeMac(t, denied())
			writeMarker(t, m.markers.accessibility, body)
			m.run(m.startDesktop(), 24*time.Hour, 2*time.Minute)
			if len(m.axAsked) != accessibilityBurstTries {
				t.Fatalf("asked %d times in a day, want %d", len(m.axAsked), accessibilityBurstTries)
			}
		})
	}
}

func TestAccessibilityNeverAskedWhenGrantedOrQuietOrNotOurs(t *testing.T) {
	granted := denied()
	granted.Accessibility = true
	m := newFakeMac(t, granted)
	m.run(m.startDesktop(), 48*time.Hour, 10*time.Minute)
	if len(m.axAsked) != 0 {
		t.Fatalf("asked %d times with the permission granted", len(m.axAsked))
	}

	m = newFakeMac(t, denied())
	m.run(m.start(ipc.HelperBinaryUserHelper, false), 48*time.Hour, 10*time.Minute)
	if len(m.axAsked) != 0 {
		t.Fatalf("the user helper asked %d times", len(m.axAsked))
	}

	t.Cleanup(resetSelfRestartSignalForTest())
	EnableSelfRestart()
	m = newFakeMac(t, denied())
	if err := m.store.Save(tccRestartHistory{Restarts: []tccRestartRecord{{At: m.now.Add(-time.Minute), Fingerprint: "fp"}}}); err != nil {
		t.Fatal(err)
	}
	m.run(m.startDesktop(), 48*time.Hour, 10*time.Minute)
	if len(m.axAsked) != 0 || len(m.srAsked) != 0 {
		t.Fatalf("a helper that restarted itself asked: Accessibility %d, Screen Recording %d", len(m.axAsked), len(m.srAsked))
	}
}

// A fresh install: macOS's own dialogs first, then one message that names
// everything still missing.
func TestFirstDialogListsEverythingAfterTheMacOSDialogsHadTime(t *testing.T) {
	m := newFakeMac(t, denied())
	l := m.startDesktop()
	m.run(l, macperm.DialogGrace, tccFastCheckInterval)
	if len(m.dialogs) != 0 || len(m.toasts) != 0 {
		t.Fatalf("spoke during the macOS dialogs: %v %v", m.dialogs, m.toasts)
	}
	m.run(l, 10*time.Minute, tccFastCheckInterval)
	want := [][]string{{macperm.FullDiskAccess, macperm.ScreenRecording, macperm.Accessibility}}
	if !reflect.DeepEqual(m.dialogs, want) {
		t.Fatalf("dialogs = %v, want exactly %v", m.dialogs, want)
	}
	if len(m.toasts) == 0 || !strings.Contains(m.toasts[0], macperm.ReminderBody(want[0])) {
		t.Fatalf("later reminders = %v", m.toasts)
	}
}

func TestFullDiskAccessAloneIsNamedAtOnce(t *testing.T) {
	m := newFakeMac(t, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "unknown", Accessibility: true})
	m.startDesktop().check()
	if want := [][]string{{macperm.FullDiskAccess}}; !reflect.DeepEqual(m.dialogs, want) {
		t.Fatalf("dialogs = %v, want %v (unverified Screen Recording is not listed)", m.dialogs, want)
	}
}

// #15070: with Full Disk Access granted, nobody was told about the others.
func TestReminderContinuesAfterFullDiskAccessIsGranted(t *testing.T) {
	m := newFakeMac(t, ipc.TCCStatus{FullDiskAccess: true, ScreenRecording: true, ScreenRecordingState: "granted"})
	writeMarker(t, m.markers.dialogShown, "2026-12-01T00:00:00Z") // the one dialog was shown long ago
	l := m.startDesktop()
	m.run(l, 10*time.Minute, tccFastCheckInterval)
	if len(m.dialogs) != 0 {
		t.Fatalf("a second first-run dialog: %v", m.dialogs)
	}
	if len(m.toasts) == 0 || !strings.Contains(m.toasts[0], "Accessibility: breeze-desktop-helper") || strings.Contains(m.toasts[0], macperm.FullDiskAccess) {
		t.Fatalf("reminders = %v", m.toasts)
	}
	m.st.Accessibility = true
	m.toasts = nil
	m.run(l, time.Hour, 10*time.Minute)
	for _, s := range m.toasts {
		if strings.Contains(s, "Missing") {
			t.Fatalf("reminded with nothing missing: %q", s)
		}
	}
}

// While macOS's dialogs have their time, the reminder toast still names Full
// Disk Access, as before.
func TestReminderDuringTheMacOSDialogsNamesFullDiskAccessOnly(t *testing.T) {
	m := newFakeMac(t, denied())
	writeMarker(t, m.markers.dialogShown, "2026-12-01T00:00:00Z")
	m.startDesktop().check()
	if len(m.toasts) != 1 || !strings.Contains(m.toasts[0], macperm.FullDiskAccess) || strings.Contains(m.toasts[0], macperm.Accessibility) {
		t.Fatalf("reminders = %v", m.toasts)
	}
}

// A helper that respawns before the grace is over still gets to speak: the
// requests on record show macOS's dialogs had their time.
func TestDialogIsNotStarvedByRespawns(t *testing.T) {
	m := newFakeMac(t, denied())
	for range 10 {
		m.run(m.startDesktop(), 3*time.Minute, 2*time.Minute)
	}
	if len(m.dialogs) != 1 || len(m.dialogs[0]) != 3 {
		t.Fatalf("dialogs = %v, want one with all three", m.dialogs)
	}
}

// `breeze-agent user-helper` needs neither Screen Recording nor
// Accessibility, so its reminder never lists them.
func TestUserHelperListsOnlyFullDiskAccess(t *testing.T) {
	m := newFakeMac(t, denied())
	m.run(m.start(ipc.HelperBinaryUserHelper, false), time.Hour, 10*time.Minute)
	if want := [][]string{{macperm.FullDiskAccess}}; !reflect.DeepEqual(m.dialogs, want) {
		t.Fatalf("dialogs = %v, want %v", m.dialogs, want)
	}
	for _, s := range m.toasts {
		if strings.Contains(s, macperm.Accessibility) {
			t.Fatalf("reminder = %q", s)
		}
	}
}

func TestHelperStaysQuietWhenTheAgentShowsTheNotice(t *testing.T) {
	m := newFakeMac(t, denied())
	m.run(m.start(ipc.HelperBinaryDesktopHelper, true), time.Hour, 10*time.Minute)
	if len(m.dialogs) != 0 || len(m.toasts) != 0 {
		t.Fatalf("helper spoke: %v %v", m.dialogs, m.toasts)
	}
	if len(m.axAsked) == 0 {
		t.Fatal("macOS's own Accessibility request does not depend on who shows the notice")
	}
}

// The marker is on disk before the dialog opens: a loop started meanwhile by
// a reconnect must not open a second one.
func TestDialogMarkerIsWrittenBeforeTheDialogOpens(t *testing.T) {
	m := newFakeMac(t, ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true})
	marked := false
	showTCCDialogFn = func([]string) { _, err := os.Stat(m.markers.dialogShown); marked = err == nil }
	m.startDesktop().check()
	if !marked {
		t.Fatal("dialog opened with no marker on disk")
	}
}

// The dialog gives up by itself before its process is killed, and offers the
// settings pane whatever is missing.
func TestDialogLivesAsLongAsItSays(t *testing.T) {
	if tccDialogCommandTimeout <= tccDialogGiveUp {
		t.Fatalf("osascript is killed after %s, before the dialog's own %s", tccDialogCommandTimeout, tccDialogGiveUp)
	}
	s := tccDialogScript([]string{macperm.Accessibility})
	for _, want := range []string{"giving up after 60", `"Open Settings"`, "Accessibility: breeze-desktop-helper"} {
		if !strings.Contains(s, want) {
			t.Errorf("script = %s, missing %s", s, want)
		}
	}
	if strings.Contains(s, "\n") {
		t.Errorf("a raw newline inside the AppleScript string: %q", s)
	}
}

// The TCC database holds the grant and only this process still reads denied
// (#11292): the self-restart cures that, a dialog right after the person
// granted it does not. A missing Screen Recording grant beside it, which rules
// the restart out, changes nothing.
func TestAccessibilityNotAskedWhenTheDenialIsStale(t *testing.T) {
	m := newFakeMac(t, denied())
	saveDiag := tccDiagnoseFn
	t.Cleanup(func() { tccDiagnoseFn = saveDiag })
	verdict := tccdiag.VerdictUnexplained
	tccDiagnoseFn = func([]tccdiag.Service) tccdiag.Diagnosis {
		return tccdiag.Diagnosis{Verdict: tccdiag.VerdictNotGranted, Services: []tccdiag.ServiceDiagnosis{
			{Service: tccdiag.ServiceScreenCapture, Verdict: tccdiag.VerdictNotGranted},
			{Service: tccdiag.ServiceAccessibility, Verdict: verdict},
		}}
	}
	l := m.startDesktop()
	m.run(l, time.Hour, 2*time.Minute)
	if len(m.axAsked) != 0 {
		t.Fatalf("asked %d times for a permission the database says is granted", len(m.axAsked))
	}
	verdict = tccdiag.VerdictNotGranted
	l.check()
	if len(m.axAsked) != 1 {
		t.Fatalf("asked %d times once it is really missing, want 1", len(m.axAsked))
	}
}

// Without a usable marker the dialog must not open at every check: once per
// process, then the reminders.
func TestDialogOpensOncePerProcessWithoutAMarker(t *testing.T) {
	m := newFakeMac(t, denied())
	m.markers.dialogShown = filepath.Join(t.TempDir(), "gone", "marker")
	m.run(m.startDesktop(), 3*time.Hour, tccFastCheckInterval)
	if len(m.dialogs) != 1 {
		t.Fatalf("the dialog opened %d times, want 1", len(m.dialogs))
	}
	if len(m.toasts) == 0 {
		t.Fatal("no reminder after the dialog")
	}
}

// Nobody can answer a permission dialog at the login window.
func TestLoginWindowHelperDoesNotAskForAccessibility(t *testing.T) {
	m := newFakeMac(t, denied())
	l := m.startDesktop()
	l.desktopContext = ipc.DesktopContextLoginWindow
	m.run(l, 48*time.Hour, 10*time.Minute)
	if len(m.axAsked) != 0 {
		t.Fatalf("asked %d times at the login window", len(m.axAsked))
	}
}
