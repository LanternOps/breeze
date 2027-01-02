//go:build windows

package tools

import "github.com/breeze-rmm/agent/internal/safemode"

// safeModeBCD are the real safe-boot flag steps.
var safeModeBCD = safeModeOps{setFlag: safemode.SetSafeBootNetwork, clearFlag: safemode.ClearSafeBootFlag}

// RebootToSafeMode sets the BCD safeboot flag to "network" and initiates
// a system reboot. If the shutdown command fails, the BCD flag is rolled
// back to prevent an accidental safe mode boot on the next organic reboot.
func RebootToSafeMode(payload map[string]any) CommandResult { return RebootToSafeModeAs("", payload) }

// RebootToSafeModeAs is RebootToSafeMode for the command commandID; see
// rebootToSafeMode for the order of the BitLocker suspension, the flag and the
// shutdown.
func RebootToSafeModeAs(commandID string, payload map[string]any) CommandResult {
	return rebootToSafeMode(commandID, payload, safeModeBCD)
}
