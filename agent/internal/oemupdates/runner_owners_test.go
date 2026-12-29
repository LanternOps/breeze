package oemupdates

import (
	"context"
	"errors"
	"testing"

	"github.com/breeze-rmm/agent/internal/procident"
)

// startedExec calls OnStart with ref the way the production Exec does once the
// process exists, then answers.
func startedExec(ref procident.Ref, during func(), res ExecResult) *fakeExec {
	return &fakeExec{run: func(ctx context.Context, spec ExecSpec) (ExecResult, error) {
		if spec.OnStart != nil {
			spec.OnStart(ref)
		}
		if during != nil {
			during()
		}
		return res, nil
	}}
}

// #14541 items 2 and 3: every vendor process a run starts is recorded, in the
// run marker (so the next agent start can find it) and as an owner of the
// flash guard section (so the section ends when it exits, not at its TTL).
func TestRunRecordsEachToolProcessAsAnOwner(t *testing.T) {
	f := newRunFixture(t)
	self, err := procident.Self()
	if err != nil {
		t.Fatal(err)
	}
	tool := procident.Ref{PID: self.PID, CreatedMs: self.CreatedMs}
	var during []procident.Ref
	var marker Marker
	f.exec = startedExec(tool, func() {
		s, active := f.guard.Active()
		if !active {
			t.Error("no section while the tool runs")
		}
		during = s.Owners
		marker, _ = ReadMarker(f.store)
	}, ExecResult{})
	f.deps.Exec = f.exec
	f.req.Categories = []string{CategoryDriver}
	f.lane.outsideFilter = true
	r := f.run()
	if r.Outcome != OutcomeSuccess {
		t.Fatalf("result = %+v", r)
	}
	if len(during) != 2 || during[1] != tool {
		t.Fatalf("section owners while the tool ran = %+v; want the agent and the tool", during)
	}
	if marker.ToolProcess == nil || *marker.ToolProcess != tool {
		t.Fatalf("marker while the tool ran = %+v; want the tool process", marker)
	}
}

// A process the section cannot name could outlive it: it is not started.
func TestRunDoesNotStartAToolTheSectionCannotRecord(t *testing.T) {
	f := newRunFixture(t)
	f.deps.Guard = &recordingGuard{inner: f.guard, beginSpawnErr: errors.New("disk full")}
	f.req.Categories = []string{CategoryDriver}
	f.lane.outsideFilter = true
	r := f.run()
	if len(f.exec.Calls()) != 0 {
		t.Fatalf("started %d processes the section could not record", len(f.exec.Calls()))
	}
	if r.Outcome != OutcomeFailed || errCode(r) != "flash_guard_unavailable" {
		t.Fatalf("result = %+v", r)
	}
}

// #14541 item 4: a BIOS run that staged its update keeps the guard as a
// restart hold; one that installed nothing, or wrote no firmware, releases it.
func TestRunHoldsTheGuardForTheRestartAfterStagedFirmware(t *testing.T) {
	for name, c := range map[string]struct {
		cats     []string
		outside  bool
		result   RunResult
		wantHold bool
	}{
		"bios staged":            {[]string{CategoryBIOS}, false, RunResult{Outcome: OutcomeSuccessRebootRequired, RebootRequired: true}, true},
		"bios partial":           {[]string{CategoryBIOS, CategoryDriver}, false, RunResult{Outcome: OutcomePartial, RebootRequired: true}, true},
		"bios all failed":        {[]string{CategoryBIOS}, false, RunResult{Outcome: OutcomeFailed}, false},
		"bios no restart":        {[]string{CategoryBIOS}, false, RunResult{Outcome: OutcomeSuccess}, false},
		"driver needing restart": {[]string{CategoryDriver}, true, RunResult{Outcome: OutcomeSuccessRebootRequired, RebootRequired: true}, false},
		"blocked reboot pending": {[]string{CategoryBIOS}, false, RunResult{Outcome: OutcomeBlockedRebootPending, RebootRequired: true}, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newRunFixture(t)
			f.req.Categories = c.cats
			f.lane.outsideFilter = c.outside
			res := c.result
			f.lane.apply = func(ctx context.Context, tool ToolState, plan FilterPlan, ex Exec) (RunResult, error) {
				res.Lane = LaneDell
				return res, nil
			}
			f.run()
			s, active := f.guard.Active()
			if active != c.wantHold || (active && !s.AwaitingRestart) {
				t.Fatalf("section after the run = %+v, %v; want restart hold %v", s, active, c.wantHold)
			}
		})
	}
}

// #14541 item 2: a vendor tool that outlived the agent may still be
// installing. A new run neither starts beside it nor overwrites the marker the
// next start reports it from.
func TestRunRefusedWhileAnEarlierToolStillRuns(t *testing.T) {
	f := newRunFixture(t)
	self, err := procident.Self()
	if err != nil {
		t.Fatal(err)
	}
	earlier := Marker{CommandID: "11111111-2222-4333-8444-555555555555", Lane: LaneDell, Trigger: TriggerOnDemand,
		StartedAt: f.clock.Now(), Stage: StageInstalling, ToolProcess: &self}
	if err := WriteMarker(f.store, earlier); err != nil {
		t.Fatal(err)
	}
	r := f.run()
	if r.Outcome != OutcomeRetryLater || errCode(r) != "vendor_tool_still_running" || len(f.lane.Applied()) != 0 {
		t.Fatalf("result = %+v", r)
	}
	m, err := ReadMarker(f.store)
	if err != nil || m.CommandID != earlier.CommandID || m.EndedAt != nil {
		t.Fatalf("marker = %+v, %v; the earlier run's marker must survive", m, err)
	}
}
