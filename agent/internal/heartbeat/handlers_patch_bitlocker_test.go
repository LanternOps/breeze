package heartbeat

import (
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

// #12321: the server-only BitLocker request rides the schedule, owned by the
// command that asked, and anything but `true` is a malformed command.
func TestScheduleRebootCarriesTheBitLockerRequest(t *testing.T) {
	useRestartSuspend(t, &rsVolume{st: restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: true}})
	h := newTestHeartbeatWithRebootManager(t)
	res := handleScheduleReboot(h, Command{ID: "cmd-77", Payload: map[string]any{
		"delayMinutes": float64(15), "reason": "Patch", "source": "patch_job", "suspendBitLocker": true,
	}})
	if res.Status != "completed" {
		t.Fatalf("status = %q (%s)", res.Status, res.Error)
	}
	if !h.rebootMgr.State().SuspendBitLocker {
		t.Fatal("the schedule does not carry the BitLocker request")
	}
	if got := scheduleRebootResultMap(t, res.Stdout); got["suspendBitLocker"] != true {
		t.Fatalf("reported suspendBitLocker = %v, want true", got["suspendBitLocker"])
	}
}

func TestScheduleRebootWithoutTheKeyDoesNotSuspend(t *testing.T) {
	h := newTestHeartbeatWithRebootManager(t)
	res := handleScheduleReboot(h, Command{ID: "cmd-78", Payload: map[string]any{
		"delayMinutes": float64(15), "reason": "Patch", "source": "patch_job",
	}})
	if res.Status != "completed" || h.rebootMgr.State().SuspendBitLocker {
		t.Fatalf("status=%q suspend=%v, want an ordinary schedule", res.Status, h.rebootMgr.State().SuspendBitLocker)
	}
}

func TestScheduleRebootRefusesAMalformedBitLockerRequest(t *testing.T) {
	h := newTestHeartbeatWithRebootManager(t)
	res := handleScheduleReboot(h, Command{ID: "cmd-79", Payload: map[string]any{
		"delayMinutes": float64(15), "reason": "Patch", "source": "patch_job", "suspendBitLocker": "yes",
	}})
	if res.Status != "failed" || h.rebootMgr.State().RebootScheduled {
		t.Fatalf("status=%q scheduled=%v, want a refusal and nothing scheduled", res.Status, h.rebootMgr.State().RebootScheduled)
	}
}

// #13259 review: an agent that cannot suspend (the guard is wired on Windows
// only) refuses the request when it arrives, not when the restart fires.
func TestScheduleRebootRefusesTheKeyWhenTheGuardIsNotWired(t *testing.T) {
	prev := restartsuspend.Default()
	restartsuspend.SetDefault(restartsuspend.New(restartsuspend.Deps{}))
	t.Cleanup(func() { restartsuspend.SetDefault(prev) })
	h := newTestHeartbeatWithRebootManager(t)
	res := handleScheduleReboot(h, Command{ID: "cmd-80", Payload: map[string]any{
		"delayMinutes": float64(15), "reason": "Patch", "source": "patch_job", "suspendBitLocker": true,
	}})
	if res.Status != "failed" || h.rebootMgr.State().RebootScheduled || !strings.Contains(res.Error, "BitLocker") {
		t.Fatalf("status=%q scheduled=%v error=%q, want a refusal on arrival", res.Status, h.rebootMgr.State().RebootScheduled, res.Error)
	}
}
