// Package macperm is the one place that knows which macOS privacy
// permissions Breeze needs, which program needs each, and which of them a
// helper's report says are missing (#15070). The helper's own reminder and
// the agent's notice both read it, so they cannot disagree. It makes no
// macOS call and is tested on every OS.
package macperm

import (
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// Permission names, as System Settings shows them.
const (
	FullDiskAccess  = "Full Disk Access"
	ScreenRecording = "Screen Recording"
	Accessibility   = "Accessibility"
)

// The programs a person has to turn on in System Settings.
const (
	programDesktopHelper = "breeze-desktop-helper"
	programAgent         = "breeze-agent"
)

// DialogGrace is how long macOS's own Screen Recording and Accessibility
// dialogs get before a Breeze message speaks about those two. The helper asks
// for Accessibility at its second check, about two minutes after Screen
// Recording, so this leaves the second dialog a few minutes as well.
const DialogGrace = 5 * time.Minute

// Missing lists the permissions st reports missing, Full Disk Access first
// (macOS has no dialog for it). An "unknown" Screen Recording state (macOS
// 26+, where the check can misreport) is not a denial and is not listed.
func Missing(st ipc.TCCStatus) []string {
	var missing []string
	if !st.FullDiskAccess {
		missing = append(missing, FullDiskAccess)
	}
	if !st.ScreenRecording && st.ScreenRecordingState != "unknown" {
		missing = append(missing, ScreenRecording)
	}
	if !st.Accessibility {
		missing = append(missing, Accessibility)
	}
	return missing
}

// Programs names the programs that need a permission (nil for a name this
// package does not know).
func Programs(permission string) []string {
	switch permission {
	case FullDiskAccess:
		return []string{programDesktopHelper, programAgent}
	case ScreenRecording, Accessibility:
		return []string{programDesktopHelper}
	}
	return nil
}

// WithoutMacOSDialogs is missing less the permissions macOS shows its own
// dialog for: what a message may name while those dialogs still have time.
func WithoutMacOSDialogs(missing []string) []string {
	return slices.DeleteFunc(slices.Clone(missing), func(p string) bool {
		return p == ScreenRecording || p == Accessibility
	})
}

// DialogBody is the helper's first-run dialog text.
func DialogBody(missing []string) string {
	return "Breeze is missing permissions on this Mac:\n\n" +
		strings.Join(lines(missing), "\n") +
		"\n\nTurn on each one for the programs named after it, in System Settings > Privacy & Security."
}

// ReminderBody is the reminder notification's text. The list comes first:
// macOS cuts a long notification at its end.
func ReminderBody(missing []string) string {
	return "Missing " + strings.Join(lines(missing), "; ") +
		". Turn them on in System Settings > Privacy & Security."
}

func lines(missing []string) []string {
	out := make([]string, 0, len(missing))
	for _, m := range missing {
		out = append(out, m+": "+strings.Join(Programs(m), ", "))
	}
	return out
}

// CombineFullDiskAccess is the device's Full Disk Access from the helper's
// probe and the agent's own. Two programs need the grant, so it holds only
// when both have it. On macOS 12 the helper's probe fails even with the grant
// (a user process cannot open the system TCC database there), so the agent's
// check decides alone. An unknown version counts as 13 or later: that can
// under-report, never claim a grant one program lacks.
func CombineFullDiskAccess(macOSMajor int, versionKnown, helper, agent bool) bool {
	if versionKnown && macOSMajor <= 12 {
		return agent
	}
	return helper && agent
}
