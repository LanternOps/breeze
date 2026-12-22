package heartbeat

import (
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/patching"
)

// #13812: the reboot manager asks the backup helper through the same idle
// signal the self-update path uses (backupHelperIdle), and stops it with the
// broker's job-targeted stop.

func TestRebootBackupGate_UsesTheSharedIdleSignal(t *testing.T) {
	busy := true
	h := &Heartbeat{backupHelperStopIfIdle: func() bool { return !busy }}
	gate := rebootBackupGate{h: h}
	if gate.BackupIdle() {
		t.Fatal("BackupIdle() = true while the helper reports a run in flight")
	}
	busy = false
	if !gate.BackupIdle() {
		t.Fatal("BackupIdle() = false with the helper idle")
	}
}

// No broker (and no seam) is "nothing to stop", exactly as backupHelperIdle
// treats it: the restart is not held up.
func TestRebootBackupGate_NoBrokerIsIdleAndStopIsANoop(t *testing.T) {
	gate := rebootBackupGate{h: &Heartbeat{}}
	if !gate.BackupIdle() {
		t.Fatal("BackupIdle() = false with no session broker")
	}
	gate.StopBackupsForRestart() // must not panic
}

// The gate the agent wires into its reboot manager reaches the backup helper:
// a busy helper is stopped before the OS is told, and the restart then goes
// ahead.
func TestRebootManagerIsWiredToTheBackupHelper(t *testing.T) {
	t.Cleanup(flashguard.SetDefault(flashguard.New(t.TempDir(), flashguard.WithLockWait(50*time.Millisecond))))

	var mu sync.Mutex
	timers := map[time.Duration][]func(){}
	var order []time.Duration
	afterFunc := func(d time.Duration, fn func()) *time.Timer {
		mu.Lock()
		timers[d] = append(timers[d], fn)
		order = append(order, d)
		mu.Unlock()
		tm := time.NewTimer(time.Hour)
		tm.Stop()
		return tm
	}
	fireLast := func() {
		mu.Lock()
		d := order[len(order)-1]
		fns := timers[d]
		mu.Unlock()
		fns[len(fns)-1]()
	}
	osCalls := 0
	seams := tempRebootSeams(t)
	seams.AfterFunc = afterFunc
	seams.ExecOSReboot = func(time.Duration) error { osCalls++; return nil }
	mgr := patching.NewRebootManagerWithSeams(func(string, string, string) {}, nil, 3, seams)
	t.Cleanup(mgr.Stop)

	busy := true
	stops := 0
	h := &Heartbeat{
		rebootMgr:              mgr,
		backupHelperStopIfIdle: func() bool { return !busy },
		backupStopForRestart:   func() int { stops++; return 1 },
	}
	h.wireRebootBackupGate()

	const delay = 15 * time.Minute
	if err := mgr.Schedule(delay, time.Now().Add(delay), "Patch install", "patch_job"); err != nil {
		t.Fatalf("Schedule: %v", err)
	}
	plan := patching.PlanReboot(delay)
	for _, fn := range timers[plan.OSInvokeAt] {
		fn()
	}
	if stops != 1 || osCalls != 0 {
		t.Fatalf("stops=%d osCalls=%d, want the backup stopped before the OS is told", stops, osCalls)
	}

	busy = false
	fireLast()
	if osCalls != 1 {
		t.Fatalf("osCalls = %d, want the restart once the backup stopped", osCalls)
	}
}
