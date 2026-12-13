package tools

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/safemode"
)

// safeModeOps are the BCD steps of a Safe Mode restart. They are seams so the
// order of suspend, flag, shutdown and rollback is tested on every OS; only
// Windows calls rebootToSafeMode with the real ones.
type safeModeOps struct {
	setFlag   func() error
	clearFlag func() error
}

var safeModeBCD = safeModeOps{setFlag: safemode.SetSafeBootNetwork, clearFlag: safemode.ClearSafeBootFlag}

// rebootToSafeMode sets the BCD safeboot flag to "network" and initiates a
// system reboot. If the shutdown command fails, the BCD flag is rolled back to
// prevent an accidental safe mode boot on the next organic reboot. An optional
// delay (minutes, 0-1440) is supported; buildShutdownCommand applies the
// minutes→seconds conversion the Windows `shutdown /t` flag needs.
//
// Order with a BitLocker suspension (#12321): suspend first, then write the
// safe-boot flag, then run the shutdown. A failed flag write resumes the
// suspension just made; a failed shutdown clears the flag and resumes it.
func rebootToSafeMode(commandID string, payload map[string]any, ops safeModeOps) CommandResult {
	startTime := time.Now()

	// Strict parse: a malformed delay must fail the command outright rather
	// than defaulting to 0, which here means an immediate forced reboot into
	// Safe Mode with the BCD flag already set (issue #3373).
	delay, err := ShutdownDelayMinutes(payload)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	slog.Info("reboot to safe mode requested", "delayMinutes", delay)

	// Before the BCD flag: a refused reboot must not leave the next boot, organic
	// or the one the firmware update needs, heading into Safe Mode.
	done, err := flashguard.Default().AdmitPowerAction(CmdRebootSafeMode)
	if err != nil {
		return NewErrorResult(fmt.Errorf("safe mode reboot refused: %w", err), time.Since(startTime).Milliseconds())
	}
	defer done()

	// Build the command BEFORE touching the BCD flag, so a construction error
	// can never strand the machine with safeboot set and no reboot scheduled.
	cmd, err := buildShutdownCommand(true, delay)
	if err != nil {
		slog.Error("failed to build shutdown command", "error", err.Error())
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	ticket, ev, err := suspendBeforeRestart(commandID, CmdRebootSafeMode, payload, delay)
	if err != nil {
		return NewErrorResult(fmt.Errorf("safe mode reboot refused: %w", err), time.Since(startTime).Milliseconds())
	}

	// Set BCD safe mode flag before initiating reboot.
	if err := ops.setFlag(); err != nil {
		slog.Error("failed to set BCD safeboot flag", "error", err.Error())
		ticket.Failed(context.Background())
		return NewErrorResult(fmt.Errorf("failed to set safe mode: %w", err), time.Since(startTime).Milliseconds())
	}
	slog.Info("BCD safeboot flag set to network")

	if err := runShutdownCommand(cmd); err != nil {
		// Rollback: clear the BCD flag so the machine doesn't accidentally
		// enter safe mode on the next organic reboot.
		rollbackErr := ops.clearFlag()
		errMsg := fmt.Sprintf("failed to initiate reboot: %v", err)
		if rollbackErr != nil {
			slog.Error("CRITICAL: shutdown failed and BCD rollback also failed",
				"shutdownError", err.Error(), "rollbackError", rollbackErr.Error())
			errMsg += fmt.Sprintf("; CRITICAL: also failed to rollback BCD flag: %v", rollbackErr)
		} else {
			slog.Warn("shutdown failed, BCD safeboot flag rolled back", "error", err.Error())
		}
		ticket.Failed(context.Background())
		return NewErrorResult(fmt.Errorf("%s", errMsg), time.Since(startTime).Milliseconds())
	}
	ticket.Issued()

	flashguard.Default().NoteCountdown(time.Duration(delay) * time.Minute)
	slog.Info("safe mode reboot initiated", "delayMinutes", delay)

	result := map[string]any{
		"command": CmdRebootSafeMode,
		"delay":   delay,
		"mode":    "network",
	}

	return NewSuccessResult(withBitLocker(result, ev), time.Since(startTime).Milliseconds())
}
