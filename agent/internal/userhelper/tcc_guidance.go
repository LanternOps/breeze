package userhelper

import (
	"os"
	"slices"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// The helper's own permission message, used while the agent does not show the
// notice (tccLoopPolicy.remindPermissions): one first-run dialog per user,
// then a notification at each check while anything is missing (#15070).

// permissionDialogShown is set once this process has shown the dialog. The
// marker file bounds it per user; this bounds it when that cannot be written.
var permissionDialogShown atomic.Bool

type guidanceKind int

const (
	guidanceNone guidanceKind = iota
	guidanceDialog
	guidanceReminder
)

// decideGuidance picks what to show and which permissions it names.
// macOSDialogsHadTime is false while macOS's own Screen Recording and
// Accessibility dialogs may still be new to the person: the reminder leaves
// those two out, and the dialog waits, because it is shown only once per user
// and has to name everything.
func decideGuidance(missing []string, macOSDialogsHadTime, dialogShown bool) (guidanceKind, []string) {
	named := missing
	if !macOSDialogsHadTime {
		named = macperm.WithoutMacOSDialogs(missing)
	}
	switch {
	case len(named) == 0:
		return guidanceNone, nil
	case dialogShown:
		return guidanceReminder, named
	case len(named) < len(missing):
		return guidanceNone, nil
	}
	return guidanceDialog, named
}

// macOSDialogsHadTime reports whether macOS's dialogs for the missing
// permissions have had macperm.DialogGrace. A loop that old is enough; a
// younger one (a respawned helper) needs each request on record to be that
// old.
func (l *tccCheckLoop) macOSDialogsHadTime(missing []string, now time.Time) bool {
	// The process before this one had waited, and restarted to show the
	// dialog. Only a Screen Recording dialog raised at this start still needs
	// a moment, and no longer than this process stays fresh.
	if l.resumeDialog && now.Sub(l.screenRecordingAsked) >= accessibilityAfterScreenRecording {
		return true
	}
	if now.Sub(l.startedAt) >= macperm.DialogGrace {
		return true
	}
	for _, p := range missing {
		var asked time.Time
		switch p {
		case macperm.ScreenRecording:
			asked = l.lastScreenRecordingRequest(now)
		case macperm.Accessibility:
			if times, err := readRequestMarker(l.markers.accessibility, now); err == nil && len(times) > 0 {
				asked = times[0]
			}
		default:
			continue // macOS has no dialog for it
		}
		if asked.IsZero() || now.Sub(asked) < macperm.DialogGrace {
			return false
		}
	}
	return true
}

// showGuidance shows the helper's permission message for status, if any. The
// dialog needs a fresh reading. Where that is not to be had, the reminder
// speaks in its place, so the person is still told.
func (l *tccCheckLoop) showGuidance(status *ipc.TCCStatus, d *tccdiag.Diagnosis) freshOutcome {
	now := l.now()
	missing := macperm.Missing(*status)
	// `breeze-agent user-helper` and the login-window helper serve nobody who
	// could be asked for the other two.
	if !l.policy.needsScreenAndInput || !l.inUserSession() {
		missing = macperm.WithoutMacOSDialogs(missing)
	}
	_, err := os.Stat(l.markers.dialogShown)
	kind, named := decideGuidance(missing, l.macOSDialogsHadTime(missing, now), !os.IsNotExist(err) || permissionDialogShown.Load())
	if kind == guidanceDialog && denialUnread(d, tccdiag.ServiceScreenCapture, tccdiag.ServiceAccessibility) {
		switch outcome := l.fresh.before(freshActionDialog); outcome {
		case freshRestarting, freshBusy:
			return outcome
		case freshHeld:
			kind = guidanceReminder
		}
	}
	switch kind {
	case guidanceDialog:
		// Marked first: the dialog blocks this loop, and one started
		// meanwhile (a reconnect) must not open a second.
		if err := os.WriteFile(l.markers.dialogShown, []byte(now.UTC().Format(time.RFC3339)), 0600); err != nil {
			log.Warn("failed to write TCC prompt marker — the dialog returns when the helper restarts",
				"path", l.markers.dialogShown, "error", err.Error())
		}
		permissionDialogShown.Store(true)
		log.Info("showing the permission dialog", "missing", named)
		permissionDialogOpen.Store(true)
		defer permissionDialogOpen.Store(false)
		showTCCDialogFn(named)
	case guidanceReminder:
		if !slices.Equal(named, l.lastReminded) {
			log.Info("reminding about missing permissions", "missing", named)
			l.lastReminded = named
		} else if (l.afterFreshRestart || l.fresh != nil && l.fresh.busy) && now.Sub(l.lastReminderAt) < tccCheckInterval-tccFastCheckInterval {
			// Each new process starts with half an hour of fast checks, and
			// a held action is looked at again soon. Neither a restart the
			// helper chose nor such a hold may repeat the reminders.
			return freshAct
		}
		l.lastReminderAt = now
		tccNotifyFn(ipc.NotifyRequest{Title: "Breeze: Permission Required", Body: macperm.ReminderBody(named)})
	}
	return freshAct
}
