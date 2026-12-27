package heartbeat

import (
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// Only explicit slices have a publication deadline during maintenance.
func (cmd Command) needsSeedDrain() bool {
	if cmd.Type != tools.CmdBackupRun || cmd.Payload["seed"] == nil {
		return false
	}
	block, _ := cmd.Payload["seed"].(map[string]any)
	return block["autoSlice"] != true
}

// Keep the upgrade watchdog's process-wide lock intact. Its timeout releases
// only the seed admission hold, since the upgrade may never return.
func (h *Heartbeat) seedDeferral(cmd Command) *tools.CommandResult {
	if !cmd.needsSeedDrain() {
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

func (h *Heartbeat) seedTime() time.Time {
	if h.seedNow != nil {
		return h.seedNow()
	}
	return time.Now()
}

// One automatic-update rule: hold seed admission while draining and attempting.
// After a failed attempt allow seeds for 1h, doubling to 6h per version;
// retries inside that window yield to seeds and never extend the window.
// Changing or withdrawing the offer resets it. Forced updates are independent.
type seedUpdateOffer struct {
	mu      sync.Mutex
	version string
	retryAt time.Time
	delay   time.Duration
	holding bool
	expired bool
}

func (h *Heartbeat) observeSeedOffer(version string) {
	s := &h.seedOffer
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.version != version {
		s.version = version
		s.retryAt = time.Time{}
		s.delay = 0
		s.holding = false
		s.expired = false
	}
}

func (h *Heartbeat) seedUpdatePending(offered bool) bool {
	if h.seedUpgradeExpired.Load() {
		return false
	}
	now := h.seedTime()
	s := &h.seedOffer
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.holding || (!now.Before(s.retryAt) && (offered || h.upgradeInProgress.Load()))
}

// Poll once per offer before starting the watchdog. The broker owns the
// fixed publication deadlines. Never hold the offer lock across a broker call.
func (h *Heartbeat) beginUpgrade(version string) bool {
	now := h.seedTime()
	s := &h.seedOffer
	s.mu.Lock()
	if h.upgradeInProgress.Load() || s.version != version {
		s.mu.Unlock()
		return false
	}
	cooling := now.Before(s.retryAt)
	s.holding = !cooling
	s.mu.Unlock()

	forwarding := h.seedForwarding.Load() > 0
	var until time.Time
	var busy bool
	if cooling {
		active := h.seedActive
		if active == nil && h.sessionBroker != nil {
			active = h.sessionBroker.HasSeedRuns
		}
		busy = forwarding || (active != nil && active())
	} else {
		stop := h.seedStop
		if stop == nil && h.sessionBroker != nil {
			stop = h.sessionBroker.StopSeedRunsForUpdate
		}
		if stop != nil {
			until, _ = stop(now)
		}
		// Synchronous forwarding lasts until the terminal reply. Once recorded,
		// its broker deadline bounds the wait too.
		busy = now.Before(until) || (until.IsZero() && forwarding)
	}
	if busy {
		h.noteUpgradeDeferredByBackup(version, now)
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.version != version || !h.upgradeInProgress.CompareAndSwap(false, true) {
		return false
	}
	s.expired = !until.IsZero()
	return true
}

func (h *Heartbeat) finishSeedAttempt(version string) {
	now := h.seedTime()
	s := &h.seedOffer
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.version == version && s.holding {
		s.delay = min(6*time.Hour, max(time.Hour, 2*s.delay))
		s.retryAt = now.Add(s.delay)
		s.holding = false
		s.expired = false
	}
}

// Recheck after prefetch without opening another drain window.
func (h *Heartbeat) backupReadyForSwap() bool {
	s := &h.seedOffer
	s.mu.Lock()
	expired := s.expired
	s.mu.Unlock()
	if expired {
		return (rebootBackupGate{h}).StopBackupHelperIfIdleOrExpiredSeeds(h.seedTime())
	}
	return h.backupHelperIdle()
}

func (g rebootBackupGate) StopBackupHelperIfIdleOrExpiredSeeds(cutoff time.Time) bool {
	h := g.h
	if h.seedStopExpired != nil {
		return h.seedStopExpired(cutoff)
	}
	return h.sessionBroker != nil && h.sessionBroker.StopBackupHelperIfIdleOrExpiredSeeds(cutoff)
}
