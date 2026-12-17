package heartbeat

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/tunnel"
)

func TestSeedOfferKeepsBeating(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := newUpgradeAttemptHeartbeat(t, true, &updateStatusRecorder{})
		h.tunnelMgr = &tunnel.Manager{}
		h.setAutoUpdate(true)
		now := time.Unix(1000, 0)
		deadline := now.Add(15 * time.Minute)
		h.seedNow = func() time.Time { return now }
		calls := 0
		h.seedStop = func(time.Time) (time.Time, bool) { calls++; return deadline, false }
		for i := 1; i <= 3; i++ {
			h.processHeartbeatResponse(&HeartbeatResponse{UpgradeTo: "0.118.0"})
			synctest.Wait()
			if reason := h.beatSkipReason(); reason != "" || calls != i || !h.seedUpdatePending(false) {
				t.Fatalf("publishing beat %d skipped=%q stop checks=%d", i, reason, calls)
			}
			now = now.Add(5 * time.Minute)
		}
	})
}

func TestSeedOfferFailureBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := newUpgradeAttemptHeartbeat(t, true, &updateStatusRecorder{})
		h.tunnelMgr = &tunnel.Manager{}
		h.setAutoUpdate(true)
		now := time.Unix(1000, 0)
		h.seedNow = func() time.Time { return now }
		calls := 0
		activeChecks := 0
		h.seedActive = func() bool { activeChecks++; return true }
		h.seedStopExpired = func(time.Time) bool { return false }
		h.seedStop = func(at time.Time) (time.Time, bool) { calls++; return at, true }
		beat := func(version string) {
			h.processHeartbeatResponse(&HeartbeatResponse{UpgradeTo: version})
			synctest.Wait()
		}
		for _, hours := range []int{1, 2, 4, 6, 6} {
			calls = 0
			beat("0.118.0")
			if calls == 0 {
				t.Fatal("did not retry drain")
			}
			now = now.Add(time.Duration(hours)*time.Hour - time.Second)
			calls = 0
			activeChecks = 0
			beat("0.118.0")
			if activeChecks != 1 || calls != 0 || h.seedUpdatePending(true) {
				t.Fatalf("stopped or refused seed during %dh backoff, calls=%d", hours, calls)
			}
			now = now.Add(time.Second)
		}
		beat("0.118.0")
		calls = 0
		beat("0.119.0")
		if calls == 0 {
			t.Fatal("new version did not reset")
		}
		calls = 0
		beat("")
		beat("0.119.0")
		if calls == 0 {
			t.Fatal("withdrawal did not reset")
		}
	})
}

func TestSeedOfferWithdrawal(t *testing.T) {
	h, _ := newUpgradeAttemptHeartbeat(t, true, &updateStatusRecorder{})
	h.tunnelMgr = &tunnel.Manager{}
	now := time.Unix(1000, 0)
	h.seedNow = func() time.Time { return now }
	h.observeSeedOffer("v")
	if !h.beginUpgrade("v") {
		t.Fatal("empty helper lost a beat")
	}
	h.finishSeedAttempt("v")
	h.upgradeInProgress.Store(false)
	if h.seedUpdatePending(true) {
		t.Fatal("expected cooldown")
	}
	h.processHeartbeatResponse(&HeartbeatResponse{})
	if !h.seedUpdatePending(true) {
		t.Fatal("withdrawn offer retained cooldown")
	}
}

func TestSeedOfferDisabledWhilePublishing(t *testing.T) {
	h, _ := newUpgradeAttemptHeartbeat(t, true, &updateStatusRecorder{})
	h.tunnelMgr = &tunnel.Manager{}
	h.setAutoUpdate(true)
	h.seedStop = func(at time.Time) (time.Time, bool) { return at.Add(time.Minute), false }
	offer := &HeartbeatResponse{UpgradeTo: "0.118.0"}
	h.processHeartbeatResponse(offer)
	if !h.seedUpdatePending(false) {
		t.Fatal("missing drain")
	}
	h.setAutoUpdate(false)
	h.processHeartbeatResponse(offer)
	if h.seedUpdatePending(false) {
		t.Fatal("disabled update held seeds indefinitely")
	}
}
