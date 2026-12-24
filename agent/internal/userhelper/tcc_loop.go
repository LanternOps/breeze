package userhelper

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// The TCC check loop's decisions, in a file every OS builds and tests. The
// macOS calls are in tcc_darwin.go, behind the seams below.

// screenRecordingRequestInterval is the minimum gap between two macOS Screen
// Recording consent dialogs raised by this helper for the same user, applied
// only while the permission is actually missing.
const screenRecordingRequestInterval = 24 * time.Hour

// captureAccessFn is the non-capturing Screen Recording check (#8390), a
// seam so the loop and the consent gate can be tested without TCC state.
var captureAccessFn = func(desktopContext string) desktop.CaptureAccessReport {
	return desktop.CheckCaptureAccess(desktop.CaptureConfig{DesktopContext: normalizedDesktopContext(desktopContext)})
}

// requestScreenRecordingFn is a seam over the prompting API.
var requestScreenRecordingFn = RequestScreenRecording

// maybeRequestScreenRecording raises the macOS Screen Recording consent dialog
// only when it can actually help. CGRequestScreenCaptureAccess() shows the
// system dialog on *every* call whose grant macOS does not attribute to this
// binary, so calling it once per helper process meant one dialog per launchd
// (re)start — every kickstart, and once per respawn in the exit-1 loop from
// #4194 (#4327). Two gates:
//
//  1. Only a known denial asks. A grant never does. An unknown state (macOS
//     26+, where preflight can report false while the grant is present and
//     nothing else could decide, #8390) does not either: asking there would
//     put the dialog up daily on a host that may already be granted, and a
//     session's ScreenCaptureKit open raises the system prompt itself when
//     the grant really is missing.
//  2. Otherwise ask at most once per screenRecordingRequestInterval per user,
//     recorded in a marker file, so a fresh install still gets its consent
//     dialog but a respawning helper cannot storm the user with them.
//
// A marker we cannot read or write fails open (we prompt), matching the FDA
// guidance marker: gate 1 already stops the reported re-prompt on its own.
//
// It reports whether it asked, so the Accessibility request can keep its
// distance even when the marker could not be written.
func maybeRequestScreenRecording(desktopContext, markerPath string, now time.Time) bool {
	access := captureAccessFn(desktopContext)
	if access.Granted() {
		log.Debug("Screen Recording already granted — not raising the consent dialog")
		return false
	}
	if !access.Denied() {
		log.Debug("Screen Recording access unverified — not raising the consent dialog", "reason", access.Reason)
		return false
	}
	if !screenRecordingRequestDue(markerPath, now) {
		log.Debug("Screen Recording consent requested recently — not raising the dialog again",
			"path", markerPath)
		return false
	}

	granted := requestScreenRecordingFn()
	log.Info("Screen Recording permission request", "alreadyGranted", granted)

	if err := os.WriteFile(markerPath, []byte(now.UTC().Format(time.RFC3339)), 0600); err != nil {
		log.Warn("failed to write Screen Recording request marker — user may see repeated prompts",
			"path", markerPath, "error", err.Error())
	}
	return true
}

// screenRecordingRequestDue reports whether enough time has passed since the
// last consent dialog. An absent, unreadable, or unparseable marker means yes.
func screenRecordingRequestDue(markerPath string, now time.Time) bool {
	data, err := os.ReadFile(markerPath)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Warn("could not read Screen Recording request marker — requesting anyway",
				"path", markerPath, "error", err.Error())
		}
		return true
	}
	last, err := time.Parse(time.RFC3339, strings.TrimSpace(string(data)))
	if err != nil {
		log.Warn("Screen Recording request marker is unparseable — requesting anyway",
			"path", markerPath, "error", err.Error())
		return true
	}
	return now.Sub(last) >= screenRecordingRequestInterval
}

// Seams over the macOS calls.
var (
	readTCCStatusFn = func(desktopContext string, reportRemoteDesktop bool) *ipc.TCCStatus {
		return ProbeTCCPermissions(desktopContext, false, reportRemoteDesktop)
	}
	// requestAccessibilityFn is the prompting Accessibility call.
	requestAccessibilityFn = RequestAccessibility
	showTCCDialogFn        = showTCCDialog
	tccNotifyFn            = showNotificationOS
)

// tccMarkers are the loop's per-user marker files.
type tccMarkers struct {
	dialogShown     string // the first-run permission dialog was shown
	screenRecording string // last Screen Recording request
	accessibility   string // recent Accessibility requests
}

// tccCheckLoop is one TCC loop's state between checks.
type tccCheckLoop struct {
	conn           *ipc.Conn
	policy         tccLoopPolicy
	desktopContext string
	restartGate    *tccRestartGate // nil unless this helper may restart itself
	fresh          *tccFreshGate   // likewise
	markers        tccMarkers
	now            func() time.Time

	startedAt            time.Time
	screenRecordingAsked time.Time // by this loop; zero when it did not ask
	accessibilityMissing bool      // at the previous check
	dialogPermsMissing   time.Time // since when this loop reports Screen Recording or Accessibility missing
	lastReminded         []string  // what the last reminder named
	lastReminderAt       time.Time
	afterFreshRestart    bool // this process was started for a fresh reading (tcc_fresh.go)
	resumeDialog         bool // and that was to show the permission dialog

	seq                 uint64
	consecutiveFailures int
	allGranted          bool
	wasAllGranted       bool
	firstCheck          bool
	denials             denialLog
}

func newTCCCheckLoop(conn *ipc.Conn, policy tccLoopPolicy, desktopContext string, restartGate *tccRestartGate, markers tccMarkers, now func() time.Time) *tccCheckLoop {
	return &tccCheckLoop{
		conn:           conn,
		policy:         policy,
		desktopContext: desktopContext,
		restartGate:    restartGate,
		markers:        markers,
		now:            now,
		startedAt:      now(),
		firstCheck:     true,
	}
}

// check is one loop tick: collect and send the status, let the self-restart
// gate see the diagnosis, then the Accessibility request, the permission
// message and the setup-finished notice. A request or message that needs a
// fresh reading can end the process instead (tcc_fresh.go).
func (l *tccCheckLoop) check() {
	status, diagnosis := collectTCCStatus(l.policy, l.desktopContext, &l.denials)
	l.allGranted = len(macperm.Missing(*status)) == 0
	if l.fresh != nil {
		l.fresh.busy = false // set again below while the reason lasts
	}
	// Before the status is out: the agent names the two permissions from it.
	if l.restartBeforeAgentNames(status, diagnosis) {
		return
	}
	if err := sendTCCStatus(l.conn, status, &l.seq); err != nil {
		l.consecutiveFailures++
		if l.consecutiveFailures >= 3 {
			log.Warn("TCC check loop exiting after repeated IPC failures",
				"failures", l.consecutiveFailures)
			return
		}
	} else {
		l.consecutiveFailures = 0
	}

	// After the status is out, so the agent has logged this verdict.
	if l.restartGate != nil && l.restartGate.observe(diagnosis) {
		return
	}

	if l.fresh != nil && l.fresh.requested {
		return // about to exit
	}

	// macOS's own Accessibility dialog, at a moment macOS can show it and
	// where somebody can answer it.
	if l.policy.promptAccessibility && l.inUserSession() && !status.Accessibility && !accessibilityDenialIsStale(diagnosis) {
		if l.askForAccessibility(diagnosis) == freshRestarting {
			return
		}
	}
	if l.accessibilityMissing && status.Accessibility {
		log.Info("Accessibility permission is now granted")
	}
	l.accessibilityMissing = !status.Accessibility

	// The Breeze message about whatever is missing, unless the agent shows
	// the permission notice itself (#10190 W04).
	if l.policy.remindPermissions && l.showGuidance(status, diagnosis) == freshRestarting {
		return
	}

	// Tell the user when setup finishes. Skip the first check so a machine
	// that was already fully granted doesn't get a spurious notification.
	if l.allGranted && !l.wasAllGranted && !l.firstCheck {
		showTCCCompleteNotification()
	}
	l.wasAllGranted = l.allGranted
	l.firstCheck = false
}

// inUserSession is false for the login-window helper, which nobody can answer.
func (l *tccCheckLoop) inUserSession() bool {
	return normalizedDesktopContext(l.desktopContext) == ipc.DesktopContextUserSession
}

// askForAccessibility raises macOS's Accessibility dialog when it is due. A
// repeat needs a fresh reading; the first request does not.
func (l *tccCheckLoop) askForAccessibility(d *tccdiag.Diagnosis) freshOutcome {
	now := l.now()
	screenRecordingAsked := l.lastScreenRecordingRequest(now)
	if denialUnread(d, tccdiag.ServiceAccessibility) &&
		accessibilityRepeatDue(l.markers.accessibility, screenRecordingAsked, now) {
		if outcome := l.fresh.before(freshActionAccessibility); outcome != freshAct {
			return outcome
		}
	}
	maybeRequestAccessibility(l.markers.accessibility, screenRecordingAsked, now)
	return freshAct
}

// restartBeforeAgentNames is the fresh reading for the agent's notice. The
// agent names Screen Recording and Accessibility from the first report that
// comes macperm.DialogGrace after they were first reported missing. This loop
// counts the same time, per connection because the agent's count usually
// starts over with it (an agent restart). When that report is due from an old
// process, the restarted one makes it. While busy the report goes out as it
// is: the server needs it too.
func (l *tccCheckLoop) restartBeforeAgentNames(status *ipc.TCCStatus, d *tccdiag.Diagnosis) bool {
	missing := macperm.Missing(*status)
	if len(macperm.WithoutMacOSDialogs(missing)) == len(missing) {
		l.dialogPermsMissing = time.Time{}
		return false
	}
	now := l.now()
	if l.dialogPermsMissing.IsZero() {
		l.dialogPermsMissing = now
	}
	return !l.policy.remindPermissions && l.fresh != nil && !l.fresh.requested &&
		now.Sub(l.dialogPermsMissing) >= macperm.DialogGrace &&
		denialUnread(d, tccdiag.ServiceScreenCapture, tccdiag.ServiceAccessibility) &&
		l.fresh.before(freshActionNotice) == freshRestarting
}

// nextInterval is nextTCCCheckInterval, sooner while something in progress
// holds back an action that needs a fresh reading.
func (l *tccCheckLoop) nextInterval(sinceStart time.Duration) time.Duration {
	want := nextTCCCheckInterval(l.allGranted, sinceStart, l.restartGate)
	if l.fresh != nil && l.fresh.busy {
		want = min(want, tccSelfRestartBusyRecheck)
	}
	return want
}

// lastScreenRecordingRequest is when macOS was last asked for Screen
// Recording: by this loop, or per the marker by an earlier process, whose
// dialog can still be open.
func (l *tccCheckLoop) lastScreenRecordingRequest(now time.Time) time.Time {
	last := l.screenRecordingAsked
	if times, err := readRequestMarker(l.markers.screenRecording, now); err == nil {
		for _, at := range times {
			if at.After(last) {
				last = at
			}
		}
	}
	return last
}

// startTCCLoop is the loop's start: the self-restart gate (nil unless this
// helper may restart itself), the prompts off when this start is one a
// self-restart asked for, and then the Screen Recording consent request under
// the resulting policy. The order matters: the quiet policy must be in place
// before anything can prompt (#4327). freshStore is the record of the restarts
// for a fresh reading, which leave the prompts on.
func startTCCLoop(conn *ipc.Conn, policy tccLoopPolicy, desktopContext string, store, freshStore tccRestartStore, guard selfRestartGuard, markers tccMarkers, now func() time.Time) *tccCheckLoop {
	policy, gate, quiet := setupTCCSelfRestart(policy, desktopContext, store, guard, now)
	if quiet {
		// The database already holds the grant: no prompt from this process.
		markAccessibilityPrompted()
		log.Info("desktop helper restarted itself for a stale TCC denial; skipping the consent prompts for this process")
	}
	loop := newTCCCheckLoop(conn, policy, desktopContext, gate, markers, now)
	if gate != nil {
		loop.useFreshGate(freshStore, guard)
	}
	// A restart for a fresh reading is no new occasion to ask: the helper that
	// restarted has asked, and without the restart it would not ask again.
	if loop.afterFreshRestart && !loop.lastScreenRecordingRequest(loop.startedAt).IsZero() {
		return loop
	}
	if requestScreenRecordingAtLoopStart(policy, desktopContext, markers.screenRecording, now()) {
		loop.screenRecordingAsked = loop.startedAt
	}
	return loop
}

// collectTCCStatus is one loop check: the permission state, plus the denial
// verdict (#10300) when the policy allows it. The diagnosis is returned for
// the self-restart gate; nil when nothing was denied or none was run.
func collectTCCStatus(policy tccLoopPolicy, desktopContext string, denials *denialLog) (*ipc.TCCStatus, *tccdiag.Diagnosis) {
	status := readTCCStatusFn(desktopContext, policy.reportRemoteDesktop)
	var diagnosis *tccdiag.Diagnosis
	if policy.diagnoseDenial {
		diagnosis = attachDenialVerdict(status)
		denials.observe(diagnosis)
	}
	return status, diagnosis
}

// requestScreenRecordingAtLoopStart raises the Screen Recording consent
// dialog at loop start, only for a helper whose policy allows it, and reports
// whether it did.
func requestScreenRecordingAtLoopStart(policy tccLoopPolicy, desktopContext, markerPath string, now time.Time) bool {
	return policy.requestScreenRecording && maybeRequestScreenRecording(desktopContext, markerPath, now)
}

func sendTCCStatus(conn *ipc.Conn, status *ipc.TCCStatus, seq *uint64) error {
	*seq++
	id := fmt.Sprintf("tcc-status-%d", *seq)
	if err := conn.SendTyped(id, ipc.TypeTCCStatus, status); err != nil {
		log.Warn("failed to send TCC status via IPC", "error", err.Error())
		return err
	}
	return nil
}

// showTCCCompleteNotification tells the user, once on the transition, that
// this helper has every permission it needs. It cannot speak for
// breeze-agent, whose own Full Disk Access it does not know.
func showTCCCompleteNotification() {
	tccNotifyFn(ipc.NotifyRequest{
		Title: "Breeze: Permissions Granted",
		Body:  "breeze-desktop-helper has every permission it needs.",
	})
}
