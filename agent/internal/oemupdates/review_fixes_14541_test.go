package oemupdates

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/procident"
)

// Review follow-ups to #14541.

// Dell's installs run under Dell's service: the section is detached, so it
// does not end merely because dcu-cli and the agent are gone.
func TestADetachedLaneMarksItsSection(t *testing.T) {
	f := newRunFixture(t)
	f.lane.outsideFilter, f.lane.detached = true, true
	f.req.Categories = []string{CategoryDriver}
	var during flashguard.Section
	f.lane.apply = func(ctx context.Context, tool ToolState, plan FilterPlan, ex Exec) (RunResult, error) {
		during, _ = f.guard.Active()
		return RunResult{Lane: LaneDell, Outcome: OutcomeSuccess}, nil
	}
	f.run()
	if !during.Detached {
		t.Fatalf("section during the run = %+v; want detached", during)
	}
	if _, active := f.guard.Active(); active {
		t.Fatal("the finished run's section was not released")
	}
}

func TestTheDellLaneIsDetached(t *testing.T) {
	var l Lane = testDellLane(t, nil)
	if d, ok := l.(detachedInstaller); !ok || !d.installsOutsideTool() {
		t.Fatal("the Dell lane must say its installs run outside the tool")
	}
}

// recoveryGuard opens a detached section the way a dead agent left it.
func recoveryGuard(t *testing.T, commandID string) *flashguard.Guard {
	t.Helper()
	// Alive while the dead agent sets the section up, gone afterwards.
	var gone atomic.Bool
	g := flashguard.New(t.TempDir(), flashguard.WithProcessChecks(
		func() (procident.Ref, error) { return procident.Ref{PID: 1, CreatedMs: 1}, nil },
		func(procident.Ref) (bool, error) { return !gone.Load(), nil }))
	defer gone.Store(true)
	if _, err := g.Enter(flashSectionKind, commandID, time.Hour); err != nil {
		t.Fatal(err)
	}
	for _, step := range []func() error{
		func() error { return g.SetDetached(commandID) },
		func() error { return g.BeginSpawn(commandID) },
		func() error { return g.AddOwner(commandID, procident.Ref{PID: 2, CreatedMs: 2}) },
	} {
		if err := step(); err != nil {
			t.Fatal(err)
		}
	}
	return g
}

// A finished orphan that staged nothing releases its section at once.
func TestARecoveredRunReleasesItsDetachedSection(t *testing.T) {
	_, _, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-password-failed.txt"), false)
	g := recoveryGuard(t, testCommandID)
	deps.Guard = g
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if s, active := g.Active(); active {
		t.Fatalf("section = %+v after the finished run was read", s)
	}
}

// A finished orphan that staged a BIOS holds it for the restart.
func TestARecoveredStageHoldsForTheRestart(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-staged.txt"), false)
	m.FlashStarted = true
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	g := recoveryGuard(t, testCommandID)
	deps.Guard = g
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if s, active := g.Active(); !active || !s.AwaitingRestart {
		t.Fatalf("section = %+v, %v; want a restart hold", s, active)
	}
}

// An orphan whose report is cut short may have been killed while Dell's
// service still writes: its section stays until the restart or its TTL.
func TestAnUnreadOrphanKeepsItsSection(t *testing.T) {
	cut := []byte("1 updates were selected. Download Size: 26.9 MB\r\n")
	_, _, deps := orphanFixture(t, captured(t, "scan-bios.txt"), cut, false)
	g := recoveryGuard(t, testCommandID)
	deps.Guard = g
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if _, active := g.Active(); !active {
		t.Fatal("a run Breeze could not read the end of released its section")
	}
}

// An orphan is not waited for past the longest a flash may run, and a process
// recorded without a creation time cannot be told from a reused id.
func TestAnOrphanIsNotWaitedForForever(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), nil, true)
	m.StartedAt = time.Now().Add(-flashguard.MaxTTL - time.Minute)
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	if OrphanStillRunning(deps, m) {
		t.Fatal("an orphan past the bound still read as running")
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if ended, _ := ReadMarker(store); ended.Outcome != OutcomeInterrupted {
		t.Fatalf("marker = %+v", ended)
	}

	_, m2, deps2 := orphanFixture(t, captured(t, "scan-bios.txt"), nil, true)
	m2.ToolProcess = &procident.Ref{PID: 4242}
	if OrphanStillRunning(deps2, m2) {
		t.Fatal("a process with no creation time was trusted as the orphan")
	}
}

// A marker this very process failed to close is closed by the next run rather
// than refusing every run until the agent restarts.
func TestRunClosesAMarkerThisProcessLeftOpen(t *testing.T) {
	f := newRunFixture(t)
	self, err := procident.Self()
	if err != nil {
		t.Fatal(err)
	}
	dead := procident.Ref{PID: 4242, CreatedMs: 9}
	f.deps.ProcessAlive = func(r procident.Ref) (bool, error) { return r == self, nil }
	stuck := Marker{CommandID: "11111111-2222-4333-8444-555555555555", Lane: LaneDell, Trigger: TriggerOnDemand,
		StartedAt: f.clock.Now(), Stage: StageInstalling, ToolProcess: &dead, Agent: &self}
	if err := WriteMarker(f.store, stuck); err != nil {
		t.Fatal(err)
	}
	r := f.run()
	if errCode(r) == "previous_run_unreported" || len(f.lane.Applied()) != 1 {
		t.Fatalf("result = %+v; the run must go ahead", r)
	}
}

func TestRunRecordsTheAgentInItsMarker(t *testing.T) {
	f := newRunFixture(t)
	f.run()
	m, err := ReadMarker(f.store)
	self, _ := procident.Self()
	if err != nil || m.Agent == nil || *m.Agent != self {
		t.Fatalf("marker = %+v, %v", m, err)
	}
}

// A hung item is failed even when the sanitizer changed its title.
func TestApplyHungMatchesTheSanitizedTitle(t *testing.T) {
	title := "Intel\x1b[31m Graphics Driver"
	res := RunResult{Outcome: OutcomeSuccess, Items: []Item{
		{Title: sanitizeToolText(title, maxItemTitle), Category: CategoryDriver, Version: "1", Result: ItemInstalled},
		{Title: "Other", Category: CategoryDriver, Version: "1", Result: ItemInstalled},
	}}
	got := applyHung(res, []hungItem{{id: "GPXYY", title: title, category: CategoryDriver}, {id: "GPXYY", title: title, category: CategoryDriver}})
	if got.Items[0].Result != ItemFailed || got.Items[1].Result != ItemInstalled || got.Outcome != OutcomePartial {
		t.Fatalf("result = %+v", got)
	}
	none := applyHung(RunResult{Outcome: OutcomeSuccess}, []hungItem{{id: "GPXYY", title: "A"}, {id: "GPXYY", title: "A"}})
	if len(none.Items) != 1 {
		t.Fatalf("a package ended twice is one item: %+v", none.Items)
	}
}

// Before each new process the marker stops naming the previous one, so a
// restart can never read an earlier process's finished output as this run's.
func TestEachSpawnClearsTheMarkersPreviousProcess(t *testing.T) {
	f := newRunFixture(t)
	f.req.Categories = []string{CategoryDriver}
	calls := 0
	var before []*procident.Ref
	f.exec.run = func(ctx context.Context, spec ExecSpec) (ExecResult, error) {
		m, _ := ReadMarker(f.store)
		before = append(before, m.ToolProcess)
		calls++
		if spec.OnStart != nil {
			spec.OnStart(procident.Ref{PID: int32(1000 + calls), CreatedMs: 1})
		}
		return ExecResult{}, nil
	}
	f.lane.apply = func(ctx context.Context, tool ToolState, plan FilterPlan, ex Exec) (RunResult, error) {
		for range 2 {
			if _, err := ex.Run(ctx, ExecSpec{Path: tool.Path}); err != nil {
				return RunResult{}, err
			}
		}
		return RunResult{Lane: LaneDell, Outcome: OutcomeSuccess}, nil
	}
	f.run()
	if len(before) != 2 || before[0] != nil || before[1] != nil {
		t.Fatalf("marker's process before each spawn = %v; want none named", before)
	}
}
