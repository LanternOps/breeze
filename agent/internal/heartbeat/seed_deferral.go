package heartbeat

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// Keep the upgrade watchdog's process-wide lock intact. Its timeout releases
// only the seed admission hold, since the upgrade may never return.
func (h *Heartbeat) seedDeferral(cmd Command) *tools.CommandResult {
	if cmd.Type != tools.CmdBackupRun || cmd.Payload["seed"] == nil {
		return nil
	}
	var reason string
	devUntil := h.seedDevUntil.Load()
	switch {
	case h.seedUpdatePending(cmd.upgradeOffered), devUntil != nil && h.seedTime().Before(*devUntil):
		reason = "deferred_for_update"
	case h.rebootMgr != nil && h.rebootMgr.RestartPending():
		reason = "deferred_for_reboot"
	default:
		return nil
	}
	result := tools.NewErrorResult(errors.New(reason), 0)
	body := map[string]any{"seedStopReason": reason}
	if block, ok := cmd.Payload["seed"].(map[string]any); ok {
		for k, field := range map[string]string{"seriesId": "seedSeriesId", "ordinal": "seedOrdinal", "baseEpoch": "seedBaseEpoch"} {
			if v, found := block[k]; found {
				body[field] = v
			}
		}
	}
	b, err := json.Marshal(body)
	if err == nil && len(b) <= 512 {
		result.Stdout = string(b)
	} else {
		result.Stdout = `{"seedStopReason":"` + reason + `"}`
	}
	return &result
}

func (g rebootBackupGate) StopSeedRuns(now time.Time) (time.Time, bool) {
	h := g.h
	if h.seedStop != nil {
		return h.seedStop(now)
	}
	if h.sessionBroker == nil {
		return time.Time{}, false
	}
	return h.sessionBroker.StopSeedRuns(now)
}

// drainSeedsForUpdate runs on the upgrade goroutine before staging any
// binaries. A true result permits a swap despite a timed-out seed only.
// New ordinary work retains the normal staged-helper veto.
func (h *Heartbeat) drainSeedsForUpdate() bool {
	now, sleep := h.seedTime, h.seedSleep
	if sleep == nil {
		sleep = time.Sleep
	}
	gate := rebootBackupGate{h}
	at := now()
	limit := at.Add(15 * time.Minute)
	for {
		forwarding := h.seedForwarding.Load() > 0
		until, ordinary := gate.StopSeedRuns(at)
		if until.IsZero() && !forwarding {
			return false
		}
		if !until.IsZero() && until.Before(limit) {
			limit = until
		}
		if !at.Before(limit) {
			return !ordinary
		}
		sleep(min(time.Second, limit.Sub(at)))
		at = now()
	}
}

func (h *Heartbeat) seedTime() time.Time {
	if h.seedNow != nil {
		return h.seedNow()
	}
	return time.Now()
}

// Recheck after prefetch without opening another drain window.
func (h *Heartbeat) onlyExpiredSeeds() bool {
	now := h.seedTime()
	until, ordinary := (rebootBackupGate{h}).StopSeedRuns(now)
	return !ordinary && !until.IsZero() && !now.Before(until)
}

// The server can keep offering a release that never gets past the
// pre-attempt checks. Bound that offer separately from a live attempt.
func (h *Heartbeat) seedUpdatePending(offered bool) bool {
	if h.seedUpgradeExpired.Load() {
		return false
	}
	if h.upgradeInProgress.Load() {
		return true
	}
	if !offered {
		return false
	}
	now := h.seedTime()
	limit := now.Add(30 * time.Minute)
	h.seedOfferUntil.CompareAndSwap(nil, &limit)
	until := h.seedOfferUntil.Load()
	return until != nil && now.Before(*until)
}
