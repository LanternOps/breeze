package heartbeat

import (
	"encoding/json"
	"os"
	"reflect"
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

// The backup series test consumes the same wire result.
func TestSeedUpdateEcho(t *testing.T) {
	h := &Heartbeat{}
	cmd := Command{Type: tools.CmdBackupRun, upgradeOffered: true, Payload: map[string]any{"seed": map[string]any{"seriesId": "0b7f3c2e-5a1d-4c8e-9f60-000000000001", "ordinal": 2, "baseEpoch": 1}}}
	got := handleBackupRun(h, cmd)
	data, err := os.ReadFile("../backup/testdata/seed-update.json")
	var want, actual map[string]any
	if err != nil || got.Status != "failed" || json.Unmarshal(data, &want) != nil || json.Unmarshal([]byte(got.Stdout), &actual) != nil || !reflect.DeepEqual(actual, want) {
		t.Fatalf("deferral %v: %+v", err, got)
	}
	cmd.upgradeOffered = false
	if h.seedDeferral(cmd) != nil {
		t.Fatal("deferral persisted after offer withdrawn")
	}
}

// The helper decides whether a normal incremental needs a checkpoint only
// after admission. Keep it on the ordinary update and reboot paths throughout.
func TestAutoSliceMaintenanceAdmission(t *testing.T) {
	for _, state := range []string{"update offered", "updating", "restart pending", "handoff"} {
		t.Run(state, func(t *testing.T) {
			h := &Heartbeat{}
			broker := newFakeBackupForwarder()
			h.backupForwarderOverride = seedHandoffBroker{broker, func() {
				if n := h.seedForwarding.Load(); n != 0 {
					t.Errorf("counted %d seed commands during ordinary forwarding", n)
				}
			}}
			cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{
				"autoSlice": true, "ordinal": 1, "seriesId": nil, "sliceKind": "reconcile",
			}}}
			switch state {
			case "update offered":
				cmd.upgradeOffered = true
			case "updating":
				h.upgradeInProgress.Store(true)
			case "restart pending":
				seams := tempRebootSeams(t)
				now := time.Unix(1000, 0)
				seams.Now = func() time.Time { return now }
				h.rebootMgr = patching.NewRebootManagerWithSeams(func(string, string, string) {}, nil, 3, seams)
				t.Cleanup(h.rebootMgr.Stop)
				if err := h.rebootMgr.Schedule(time.Hour, now.Add(2*time.Hour), "patch", "patch_job"); err != nil {
					t.Fatal(err)
				}
			}
			if got := handleBackupRun(h, cmd); got.Status != "completed" || broker.forwardCount() != 1 {
				t.Fatalf("ordinary admission: %+v, forwarded %d", got, broker.forwardCount())
			}
		})
	}
}
