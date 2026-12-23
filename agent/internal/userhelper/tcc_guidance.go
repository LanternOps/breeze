package userhelper

import (
	"os"
	"slices"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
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

// showGuidance shows the helper's permission message for status, if any.
func (l *tccCheckLoop) showGuidance(status *ipc.TCCStatus) {
	now := l.now()
	missing := macperm.Missing(*status)
	// `breeze-agent user-helper` and the login-window helper serve nobody who
	// could be asked for the other two.
	if !l.policy.needsScreenAndInput || !l.inUserSession() {
		missing = macperm.WithoutMacOSDialogs(missing)
	}
	_, err := os.Stat(l.markers.dialogShown)
	kind, named := decideGuidance(missing, l.macOSDialogsHadTime(missing, now), !os.IsNotExist(err) || permissionDialogShown.Load())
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
		showTCCDialogFn(named)
	case guidanceReminder:
		if !slices.Equal(named, l.lastReminded) {
			log.Info("reminding about missing permissions", "missing", named)
			l.lastReminded = named
		}
		tccNotifyFn(ipc.NotifyRequest{Title: "Breeze: Permission Required", Body: macperm.ReminderBody(named)})
	}
}
