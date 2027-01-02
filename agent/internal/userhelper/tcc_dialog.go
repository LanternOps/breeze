package userhelper

import (
	"fmt"
	"time"

	"github.com/breeze-rmm/agent/internal/macperm"
)

const (
	// tccDialogGiveUp is how long the first-run permission dialog stays up
	// unanswered.
	tccDialogGiveUp = 60 * time.Second
	// tccDialogCommandTimeout bounds the osascript that draws it. It must
	// outlast tccDialogGiveUp, or the process is killed and the dialog is
	// gone before its own time is up.
	tccDialogCommandTimeout = tccDialogGiveUp + 15*time.Second
	tccDialogOpenSettings   = "Open Settings"
)

// tccDialogScript is the osascript source of the permission dialog. It uses a
// bare `display dialog` (no `tell application` wrapper), so it neither starts
// Script Editor nor needs System Events access.
func tccDialogScript(missing []string) string {
	return fmt.Sprintf(`display dialog "%s" buttons {"Later", "%s"} default button "%s" with title "Breeze: Permissions Required" giving up after %d`,
		escapeAppleScript(macperm.DialogBody(missing)), tccDialogOpenSettings, tccDialogOpenSettings, int(tccDialogGiveUp/time.Second))
}
