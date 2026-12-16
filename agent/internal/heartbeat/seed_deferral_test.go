package heartbeat

import (
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/updater"
)

func TestOrdinaryBackupMaintenanceGates(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, _ := newUpgradeAttemptHeartbeat(t, true, rec)
	stops, checks := 0, 0
	h.backupStopForRestart = func() int { stops++; return 1 }
	h.backupHelperStopIfIdle = func() bool { checks++; return false }
	h.doUpgradeAttempt("0.118.0")
	gate := rebootBackupGate{h}
	if checks != 1 || rec.count() != 0 || stops != 0 || gate.BackupIdle() || checks != 2 {
		t.Fatal("busy ordinary helper should defer swap and gate reboot without stopping")
	}
	gate.StopBackupsForRestart()
	if stops != 1 {
		t.Fatal("expected explicit stop")
	}
}

func TestSeedDeferredBeforeHelperSpawn(t *testing.T) {
	h := &Heartbeat{}
	cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{"seriesId": nil, "baseEpoch": 0, "ordinal": 1}}}
	check := func(reason string) {
		t.Helper()
		result := handleBackupRun(h, cmd)
		if result.Status != "failed" || !strings.Contains(result.Stdout, reason) || !strings.Contains(result.Stdout, `"seedSeriesId":null`) {
			t.Fatalf("wanted %s, got %+v", reason, result)
		}
	}
	cmd.upgradeOffered = true
	check("deferred_for_update")
	cmd.upgradeOffered = false
	h.upgradeInProgress.Store(true)
	check("deferred_for_update")
	h.upgradeInProgress.Store(false)
	now := time.Unix(1000, 0)
	h.seedNow = func() time.Time { return now }
	until := now.Add(30 * time.Minute)
	h.seedDevUntil.Store(&until)
	check("deferred_for_update")
	now = until
	if h.seedDeferral(cmd) != nil {
		t.Fatal("forced update never released")
	}
	seams := tempRebootSeams(t)
	seams.Now = h.seedNow
	h.rebootMgr = patching.NewRebootManagerWithSeams(func(string, string, string) {}, nil, 3, seams)
	t.Cleanup(h.rebootMgr.Stop)
	h.wireRebootBackupGate()
	if err := h.rebootMgr.Schedule(time.Hour, now.Add(2*time.Hour), "patch", "patch_job"); err != nil {
		t.Fatal(err)
	}
	check("deferred_for_reboot")
	delete(cmd.Payload, "seed")
	if got := handleBackupRun(h, cmd); got.Stdout != "" {
		t.Fatalf("ordinary result %+v", got)
	}
}

func TestSeedDrainBeforeUpdate(t *testing.T) {
	for _, early := range []bool{true, false} {
		now := time.Unix(1000, 0)
		deadline := now.Add(15 * time.Minute)
		h := &Heartbeat{}
		h.seedNow = func() time.Time { return now }
		h.seedSleep = func(d time.Duration) { now = now.Add(d) }
		h.seedStop = func(at time.Time) (time.Time, bool) {
			if early && at.Unix() == 1002 {
				return time.Time{}, false
			}
			return deadline, false
		}
		expired := h.drainSeedsForUpdate()
		if expired == early || (!early && !now.Equal(deadline)) || (early && now.Unix() != 1002) {
			t.Fatalf("expired=%v, time=%v", expired, now)
		}
	}
}

func TestSeedDeferredUntilUpgradeWatchdog(t *testing.T) {
	h := &Heartbeat{}
	h.upgradeInProgress.Store(true)
	h.seedUpgradeExpired.Store(true)
	cmd := Command{Type: tools.CmdBackupRun, upgradeOffered: true, Payload: map[string]any{"seed": map[string]any{}}}
	if got := h.seedDeferral(cmd); got != nil {
		t.Fatalf("watchdog did not release seed: %+v", got)
	}
	if !h.upgradeInProgress.Load() {
		t.Fatal("lost process-wide upgrade lock")
	}
}

func TestSeedDrainUpdateTimeoutDoesNotBypassOrdinary(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, _ := newUpgradeAttemptHeartbeat(t, true, rec)
	now := time.Unix(1000, 0)
	h.seedNow = func() time.Time { return now }
	h.seedSleep = func(d time.Duration) { now = now.Add(d) }
	h.seedStop = func(at time.Time) (time.Time, bool) {
		return time.Unix(1002, 0), at.Unix() >= 1002
	}
	h.doUpgradeAttempt("0.118.0")
	if now.Unix() != 1002 || rec.count() != 0 {
		t.Fatalf("time %v announcements %d", now, rec.count())
	}
}

func TestSeedStopHandoffBeforeRestart(t *testing.T) {
	h := &Heartbeat{}
	h.seedForwarding.Add(1)
	if (rebootBackupGate{h}).BackupIdle() {
		t.Fatal("restart raced admission")
	}
}

func TestSeedDeferredUntilFailedOfferRetries(t *testing.T) {
	h := &Heartbeat{}
	now := time.Unix(1000, 0)
	h.seedNow = func() time.Time { return now }
	cmd := Command{Type: tools.CmdBackupRun, upgradeOffered: true, Payload: map[string]any{"seed": map[string]any{}}}
	for range 2 {
		if got := h.seedDeferral(cmd); got == nil {
			t.Fatal("expected update deferral")
		}
		now = now.Add(15 * time.Minute)
	}
	if got := h.seedDeferral(cmd); got != nil {
		t.Fatal("a repeated offer blocked seed forever")
	}
}

func TestSeedDrainTimeoutPermitsSwap(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, _ := newUpgradeAttemptHeartbeat(t, true, rec)
	now := time.Unix(1000, 0)
	h.seedNow = func() time.Time { return now }
	h.seedSleep = func(d time.Duration) { now = now.Add(d) }
	h.seedStop = func(time.Time) (time.Time, bool) {
		return time.Unix(1002, 0), false
	}
	// Leave all real files untouched, even if the gate passes.
	lease, ok := updater.TryBeginProcessMutation("test")
	if !ok {
		t.Fatal("mutation lease unavailable")
	}
	defer lease.Release()
	h.doUpgradeAttempt("0.118.0")
	if now.Unix() != 1002 || rec.count() != 1 {
		t.Fatalf("time %v announcements %d", now, rec.count())
	}
}
