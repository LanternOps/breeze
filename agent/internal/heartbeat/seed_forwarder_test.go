package heartbeat

import (
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

func TestSeedRechecksDeferralAfterSpawn(t *testing.T) {
	broker := newFakeBackupForwarder()
	h := &Heartbeat{backupForwarderOverride: broker}
	cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{}}}
	got := forwardToBackupHelperWithin(h, cmd, func() (time.Duration, *tools.CommandResult) {
		h.upgradeInProgress.Store(true)
		return time.Minute, nil
	})
	if !h.upgradeInProgress.Load() || got.Status != "failed" || !strings.Contains(got.Stdout, "deferred_for_update") || broker.forwardCount() != 0 || h.seedForwarding.Load() != 0 {
		t.Fatalf("seed after spawn: %+v, forwarded %d, in flight %d", got, broker.forwardCount(), h.seedForwarding.Load())
	}
}

type seedHandoffBroker struct {
	*fakeBackupForwarder
	beforeAdmission func()
}

func (b seedHandoffBroker) ForwardBackupCommand(id, kind string, payload []byte, timeout time.Duration, async bool, queue ...bool) (*ipc.Envelope, error) {
	b.beforeAdmission()
	return b.fakeBackupForwarder.ForwardBackupCommand(id, kind, payload, timeout, async, queue...)
}

func TestSeedForwardingAcrossRestartSchedule(t *testing.T) {
	now := time.Unix(1000, 0)
	h := &Heartbeat{seedNow: func() time.Time { return now }, backupHelperStopIfIdle: func() bool { return true }}
	seams := tempRebootSeams(t)
	seams.Now = h.seedNow
	h.rebootMgr = patching.NewRebootManagerWithSeams(func(string, string, string) {}, nil, 3, seams)
	t.Cleanup(h.rebootMgr.Stop)
	h.wireRebootBackupGate()
	broker := newFakeBackupForwarder()
	stopped := 0
	h.seedStop = func(time.Time) (time.Time, bool) {
		// The schedule's first stop cannot see a run still in transit.
		if broker.forwardCount() > 0 {
			stopped++
		}
		return time.Time{}, false
	}
	gate := rebootBackupGate{h}
	h.backupForwarderOverride = seedHandoffBroker{broker, func() {
		if gate.BackupIdle() {
			t.Error("restart saw idle helper during seed handoff")
		}
		if err := h.rebootMgr.Schedule(time.Hour, now.Add(2*time.Hour), "patch", "patch_job"); err != nil {
			t.Fatal(err)
		}
	}}
	cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{}}}
	got := forwardToBackupHelper(h, cmd, time.Minute)
	if got.Status != "completed" || stopped != 1 || !gate.BackupIdle() {
		t.Fatalf("seed handoff: %+v, post-admission stops %d, in flight %d", got, stopped, h.seedForwarding.Load())
	}
}

func TestSeedForwardAfterUpdate(t *testing.T) {
	broker := newFakeBackupForwarder()
	h := &Heartbeat{backupForwarderOverride: broker}
	cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{"ordinal": 2, "baseEpoch": 1, "seriesId": "series"}}}
	h.upgradeInProgress.Store(true)
	if got := forwardToBackupHelper(h, cmd, time.Minute); got.Status != "failed" || !strings.Contains(got.Stdout, "deferred_for_update") || broker.forwardCount() != 0 {
		t.Fatalf("pending update: %+v", got)
	}
	h.upgradeInProgress.Store(false)
	if got := forwardToBackupHelper(h, cmd, time.Minute); got.Status != "completed" || broker.forwardCount() != 1 {
		t.Fatalf("after update: %+v", got)
	}
}
