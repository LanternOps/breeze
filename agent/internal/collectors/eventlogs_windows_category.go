package collectors

// This file intentionally carries no build constraint (the trailing
// "_category" keeps Go's filename GOOS matching from applying) so the
// Windows System-log classification can be unit-tested on macOS/Linux CI.

import "strings"

// hardwareSystemLogProviders are Windows System-log providers whose errors
// describe physical storage, filesystem integrity, or machine-check faults.
// Keys are lowercase with any "Microsoft-Windows-" prefix removed.
var hardwareSystemLogProviders = map[string]bool{
	"disk":        true,
	"ntfs":        true,
	"volmgr":      true,
	"volsnap":     true,
	"storahci":    true,
	"stornvme":    true,
	"whea-logger": true,
	"kernel-whea": true,
}

// classifySystemLogEntry maps a Windows System-log entry to the "hardware" or
// "system" event-log category. Classification is currently provider-based;
// eventID is accepted so ID-specific rules can be added without changing
// callers. Anything not recognised as a hardware provider is "system".
func classifySystemLogEntry(provider string, eventID int) string {
	_ = eventID
	p := strings.ToLower(strings.TrimSpace(provider))
	p = strings.TrimPrefix(p, "microsoft-windows-")
	switch {
	case hardwareSystemLogProviders[p]:
		return "hardware"
	case strings.HasPrefix(p, "iastor"): // Intel RST: iaStorA, iaStorAC, iaStorAVC, iaStorV
		return "hardware"
	case strings.Contains(p, "thermal"):
		return "hardware"
	default:
		return "system"
	}
}

// systemLogQueryEnabled reports whether the Windows System-log error query
// should run: its entries are split between "hardware" and "system", so it is
// needed when either category is enabled.
func systemLogQueryEnabled(categories []string) bool {
	return categoryEnabled(categories, "hardware") || categoryEnabled(categories, "system")
}

// windowsPowerEventIDs are the System-log event IDs collected by
// the system-power stream: 41 unexpected shutdown (Kernel-Power), 1074 planned
// shutdown, 6005 boot, 6006 clean shutdown, 6008 unexpected shutdown,
// 6009 OS info at boot.
var windowsPowerEventIDs = []int{41, 1074, 6005, 6006, 6008, 6009}

// windowsSystemAuditEvent is a System-log event that Windows logs at the
// Information level although technicians want to know about it (#15186).
type windowsSystemAuditEvent struct {
	id        int
	provider  string // Other providers reuse the ID for unrelated events.
	eventType string
}

// windowsSystemAuditEvents are collected by the system-power stream too: one
// more stream would cost one more PowerShell process in every pass.
var windowsSystemAuditEvents = []windowsSystemAuditEvent{
	{104, "Microsoft-Windows-Eventlog", "log_cleared"},     // A log other than Security was cleared; Security logs 1102.
	{7045, "Service Control Manager", "service_installed"}, // A service or driver was installed.
}

// windowsSystemAuditEventType returns "" for any other event.
func windowsSystemAuditEventType(provider string, eventID int) string {
	for _, e := range windowsSystemAuditEvents {
		if e.id == eventID && strings.EqualFold(e.provider, provider) {
			return e.eventType
		}
	}
	return ""
}

func isWindowsPowerEventID(eventID int) bool {
	for _, id := range windowsPowerEventIDs {
		if id == eventID {
			return true
		}
	}
	return false
}

// systemLogCategoryFor classifies a System-log error entry and reports whether
// to keep it: its derived category must be enabled, and "system" entries with
// a power event ID are left to the system-power stream (which runs whenever
// "system" is enabled) so they are not emitted twice.
func systemLogCategoryFor(categories []string, provider string, eventID int) (string, bool) {
	category := classifySystemLogEntry(provider, eventID)
	if !categoryEnabled(categories, category) {
		return category, false
	}
	if category == "system" && isWindowsPowerEventID(eventID) {
		return category, false
	}
	return category, true
}
