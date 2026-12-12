// Deferral arithmetic and its on-disk ledger (issue #3207).
//
// Untagged on purpose, for the same reason reboot_plan.go is: ./internal/patching
// is not in the test-agent-windows package allowlist (#3019, #3046), so anything
// behind a build tag is tested nowhere in CI.
//
// The COUNTER is a UX affordance; the DEADLINE is the guarantee. A deferral is
// always clamped to the deadline the API sent, and refused outright when the
// clamp leaves less room than MinRebootDelay. That is what finally gives
// RebootState.Deadline a job (#3253: stored and reported, never enforced).
package patching

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
)

const deferralLedgerFile = "reboot_deferrals.json"

// Refusal reasons. These are shown to the signed-in user verbatim (W3), so they
// are phrased as statements about their restart rather than about the agent.
const (
	deferralReasonNotEnabled      = "deferral is not enabled by policy"
	deferralReasonNoneRemaining   = "no postponements remaining"
	deferralReasonDeadlineReached = "the restart deadline has been reached"
)

// DeferralPolicy is the budget for ONE scheduled reboot, resolved server-side
// and delivered on the schedule_reboot payload. Its zero value is "no deferral",
// which is what every pre-#3207 call site and every old API produces — an absent
// policy must never widen what the agent will do.
type DeferralPolicy struct {
	Allowed         bool
	MaxDeferrals    int
	DeferralMinutes int
}

// DeferralOutcome is the verdict on one postponement request.
type DeferralOutcome struct {
	Granted bool
	// NewDelay is the delay to re-schedule under. Only set when Granted.
	NewDelay time.Duration
	// Reason explains a refusal and is intended to be shown to the user. Only
	// set when the request was refused.
	Reason string
}

// ComputeDeferral is pure: no clock, no disk, no locks. Everything that decides
// whether a user may postpone their restart lives here so it can be asserted
// exhaustively without driving timers.
//
// The window is added to the CURRENTLY SCHEDULED time, not to now. Computing it
// from now instead looks equivalent and is not: with a 120-minute reboot delay
// and a 60-minute postponement — both well inside the configurable ranges —
// "now + 60m" moves the restart an hour EARLIER, so the user who pressed
// Postpone loses an hour. It also has to be this way to agree with the deadline
// the API derives, `scheduledAt + maxDeferrals * deferralMinutes`
// (apps/api/src/services/patchRebootHandler.ts): spending the whole budget then
// lands exactly on the deadline rather than short of it.
func ComputeDeferral(policy DeferralPolicy, used int, now, scheduledAt, deadline time.Time) DeferralOutcome {
	if !policy.Allowed || policy.MaxDeferrals <= 0 || policy.DeferralMinutes <= 0 {
		return DeferralOutcome{Reason: deferralReasonNotEnabled}
	}
	if used >= policy.MaxDeferrals {
		return DeferralOutcome{Reason: deferralReasonNoneRemaining}
	}

	// An overdue schedule would otherwise push off a time already in the past.
	base := scheduledAt
	if base.Before(now) {
		base = now
	}
	target := base.Add(time.Duration(policy.DeferralMinutes) * time.Minute)
	// The clamp: the deadline is the guarantee (#3253).
	if target.After(deadline) {
		target = deadline
	}
	// A deadline at or before the current schedule leaves nothing to postpone
	// into. Before it would pull the restart FORWARD; equal to it would move
	// nothing at all — and that second case used to be granted, so the user
	// pressed Postpone, spent one of a finite number of postponements, and the
	// countdown re-armed at the very same instant. A postponement that does not
	// postpone is worse than a refusal: the refusal at least says why, in words
	// the user sees ("the restart deadline has been reached").
	if !target.After(base) {
		return DeferralOutcome{Reason: deferralReasonDeadlineReached}
	}
	delay := target.Sub(now)
	if delay < MinRebootDelay {
		return DeferralOutcome{Reason: deferralReasonDeadlineReached}
	}
	return DeferralOutcome{Granted: true, NewDelay: delay}
}

// DeferralLedger persists the count for ONE reboot campaign, keyed by its hard
// deadline truncated to the minute. A schedule carrying a different deadline is
// a different administrator decision (Schedule is documented last-writer-wins),
// so it legitimately starts a fresh budget — the deadline still bounds it.
//
// Best-effort by design: a missing, corrupt, or expired ledger means zero
// deferrals used, never an error that blocks a reboot. Losing the count costs
// the user an extra postponement after an agent restart; it can never let them
// postpone past the deadline, because the deadline is enforced separately.
type DeferralLedger struct {
	Deadline time.Time `json:"deadline"`
	Used     int       `json:"used"`
	// Pending is the schedule this campaign is on, so an agent restart can
	// re-arm it (#12827, reboot_pending.go). Nil when nothing is scheduled.
	// An older agent ignores it and reads the file as a plain ledger.
	Pending *PendingRebootRecord `json:"pending,omitempty"`
}

func deferralLedgerPath() string {
	return filepath.Join(config.GetDataDir(), deferralLedgerFile)
}

// LoadDeferralLedger returns how many postponements this campaign has already
// used. Zero for anything it cannot positively confirm.
func LoadDeferralLedger(path string, deadline, now time.Time) int {
	data, err := os.ReadFile(path)
	if err != nil {
		// Missing is the normal case on the first deferral of a campaign; a
		// genuine read error is still only worth a debug line because the
		// consequence is bounded (one extra postponement, never a missed
		// deadline) — unlike the reboot-history file, which IS the circuit
		// breaker's memory and therefore warns.
		if !os.IsNotExist(err) {
			log.Debug("reboot deferral ledger unreadable; postponement count resets to zero",
				"path", path, "error", err)
		}
		return 0
	}
	var ledger DeferralLedger
	if err := json.Unmarshal(data, &ledger); err != nil {
		log.Warn("reboot deferral ledger is corrupt; postponement count resets to zero",
			"path", path, "error", err)
		return 0
	}
	if !ledger.Deadline.Truncate(time.Minute).Equal(deadline.Truncate(time.Minute)) {
		return 0
	}
	if !ledger.Deadline.After(now) {
		return 0
	}
	if ledger.Used < 0 {
		return 0
	}
	return ledger.Used
}

// SaveDeferralLedger records the count for this campaign.
//
// Written atomically (temp file in the same directory, then rename) so a crash
// or a full disk mid-write leaves the previous count in place instead of a
// truncated file. A torn ledger would read back as zero used, which quietly
// hands the user their whole budget again.
func SaveDeferralLedger(path string, deadline time.Time, used int) error {
	return writeDeferralLedger(path, DeferralLedger{Deadline: deadline, Used: used})
}

// writeDeferralLedger is SaveDeferralLedger for a whole ledger, pending
// restart record included (#12827).
func writeDeferralLedger(path string, ledger DeferralLedger) error {
	data, err := json.Marshal(ledger)
	if err != nil {
		return err
	}
	return writeFileAtomic(path, data)
}

// writeFileAtomic replaces path with data: a temp file in the same directory,
// flushed, then renamed over it, so a crash or a full disk mid-write leaves the
// previous file in place rather than a truncated one.
func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() {
		// No-op once the rename succeeded; on any failure path this is what
		// keeps the temp file from accumulating in the data dir.
		_ = os.Remove(tmpName)
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	// Flush to the device before the rename, so a power loss cannot leave the
	// renamed file present but empty. A caller may read an empty file as
	// corrupt: the deferral ledger then reads as "zero used", and the user
	// silently gets their whole budget again.
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("rename %s into place: %w", filepath.Base(path), err)
	}
	return nil
}
