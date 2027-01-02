package oemupdates

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/procident"
)

// #14818 item 2. The lab stopped the agent while dcu-cli was still scanning. A
// scan installs nothing, but the run read as interrupted mid-install and its
// flash guard section refused every later run for up to 3 hours.

// nextAgent is what the next agent process finds after this one ended while a
// vendor process of the run was still running.
type nextAgent struct {
	store *memStore
	guard *flashguard.Guard
	deps  Deps
	// toolRuns is whether the vendor process still runs.
	toolRuns bool
}

// agentStopsDuring runs the real Dell lane through the runner and copies the
// durable state at the moment the vendor process started with arg is running,
// recorded, and the agent ends.
func agentStopsDuring(t *testing.T, arg string) *nextAgent {
	t.Helper()
	f := newRunFixture(t)
	// The section is copied to its own directory, so the finished first run
	// does not touch it.
	dir := t.TempDir()
	guardDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	firstDir := filepath.Join(guardDir, "first")
	f.deps.Guard = flashguard.New(firstDir, flashguard.WithClock(f.clock.Now))
	var next *nextAgent
	pid := int32(4000)
	f.exec.run = func(_ context.Context, spec ExecSpec) (ExecResult, error) {
		pid++
		if spec.StdoutFile != "" {
			if err := os.WriteFile(spec.StdoutFile, nil, 0o600); err != nil {
				return ExecResult{}, err
			}
		}
		if spec.OnStart != nil {
			spec.OnStart(procident.Ref{PID: pid, CreatedMs: 9})
		}
		if next == nil && slices.Contains(spec.Args, arg) {
			next = copyForNextAgent(t, f, firstDir, filepath.Join(guardDir, "next"))
		}
		return ExecResult{ExitCode: 500}, nil
	}
	lane := testDellLane(t, map[string]string{dcu64: "5.7.2"})
	if r := Run(context.Background(), f.req, lane, f.deps); r.Outcome != OutcomeNoUpdates {
		t.Fatalf("the uninterrupted run = %+v", r)
	}
	if next == nil {
		t.Fatalf("no vendor process ran with %s", arg)
	}
	return next
}

func copyForNextAgent(t *testing.T, f *runFixture, fromGuard, toGuard string) *nextAgent {
	t.Helper()
	next := &nextAgent{store: newMemStore(), toolRuns: true}
	f.store.mu.Lock()
	for name, data := range f.store.files {
		next.store.files[name] = slices.Clone(data)
	}
	next.store.root = f.store.root
	f.store.mu.Unlock()
	if err := os.CopyFS(toGuard, os.DirFS(fromGuard)); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(toGuard, 0o700); err != nil {
		t.Fatal(err)
	}
	// The marker names the agent that ended, not this process.
	m, err := ReadMarker(next.store)
	if err != nil {
		t.Fatal(err)
	}
	m.Agent = &procident.Ref{PID: 1, CreatedMs: 1}
	if err := WriteMarker(next.store, m); err != nil {
		t.Fatal(err)
	}
	alive := func(procident.Ref) (bool, error) { return next.toolRuns, nil }
	self := procident.Ref{PID: 2, CreatedMs: 2}
	next.guard = flashguard.New(toGuard, flashguard.WithClock(f.clock.Now), flashguard.WithProcessChecks(
		func() (procident.Ref, error) { return self, nil },
		func(r procident.Ref) (bool, error) { return r == self || next.toolRuns, nil }))
	next.deps = f.deps
	next.deps.Store, next.deps.Guard, next.deps.ProcessAlive = next.store, next.guard, alive
	next.deps.Exec = &fakeExec{}
	return next
}

func (n *nextAgent) recover(t *testing.T) Marker {
	t.Helper()
	if err := RecoverInterrupted(n.deps); err != nil {
		t.Fatal(err)
	}
	m, err := ReadMarker(n.store)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestARunInterruptedDuringTheScanAppliedNothingAndHoldsNothing(t *testing.T) {
	n := agentStopsDuring(t, "/scan")

	// The scan still runs: nothing is closed or released yet.
	if m := n.recover(t); m.EndedAt != nil {
		t.Fatalf("marker = %+v while the scan still runs", m)
	}
	if _, active := n.guard.Active(); !active {
		t.Fatal("the section ended while the scan still runs")
	}

	n.toolRuns = false
	open, _ := ReadMarker(n.store)
	if res := open.InterruptedResult(); res.Outcome != OutcomeInterrupted || errCode(res) != "agent_restarted_before_install" ||
		res.RebootRequired || res.ShutdownRequired || len(res.Items) != 0 || res.Validate() != nil {
		t.Fatalf("result = %+v; want interrupted before any install", res)
	}
	if m := n.recover(t); m.EndedAt == nil || m.Outcome != OutcomeInterrupted || m.RebootRequired {
		t.Fatalf("marker = %+v", m)
	}
	if s, active := n.guard.Active(); active {
		t.Fatalf("section = %+v after a scan that changed nothing", s)
	}
	// It waited for a restart this run never caused.
	if list, err := readPendingVerifications(n.store); err != nil || len(list) != 0 {
		t.Fatalf("pending verifications = %+v, %v", list, err)
	}

	// The device takes the next run.
	f := newRunFixture(t)
	f.deps.Store, f.deps.Guard, f.deps.ProcessAlive = n.store, n.guard, n.deps.ProcessAlive
	if r := f.run(); r.Outcome != OutcomeSuccess {
		t.Fatalf("the next run = %+v (%s)", r, errCode(r))
	}
}

// The apply may have handed a package to Dell's service: an interrupted apply
// keeps its section, its verification and its result as they were.
func TestARunInterruptedDuringTheApplyKeepsItsSection(t *testing.T) {
	n := agentStopsDuring(t, "/applyUpdates")
	n.toolRuns = false // killed: it left no return code
	open, _ := ReadMarker(n.store)
	if res := open.InterruptedResult(); errCode(res) != "agent_restarted_during_installing" {
		t.Fatalf("result = %+v", res)
	}
	if m := n.recover(t); m.EndedAt == nil || m.Outcome != OutcomeInterrupted {
		t.Fatalf("marker = %+v", m)
	}
	if _, active := n.guard.Active(); !active {
		t.Fatal("an interrupted apply released its section")
	}
	if list, err := readPendingVerifications(n.store); err != nil || len(list) != 1 {
		t.Fatalf("pending verifications = %+v, %v", list, err)
	}
}

// The marker says "scan only" from the first scan until, and never again after,
// a process that may install. It is read here before each process is recorded,
// which is what an agent killed at that moment leaves.
func TestTheMarkerSaysScanOnlyUntilTheFirstInstall(t *testing.T) {
	for _, c := range []struct {
		name     string
		readOnly []bool
		want     []bool
	}{
		{"scan then apply", []bool{true, false}, []bool{true, false}},
		{"two scans", []bool{true, true}, []bool{true, true}},
		{"a scan after an apply", []bool{false, true}, []bool{false, false}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newRunFixture(t)
			var got []bool
			f.exec.run = func(_ context.Context, spec ExecSpec) (ExecResult, error) {
				m, err := ReadMarker(f.store)
				if err != nil {
					return ExecResult{}, err
				}
				got = append(got, m.ScanOnly)
				return ExecResult{}, nil
			}
			f.lane.apply = func(ctx context.Context, tool ToolState, _ FilterPlan, ex Exec) (RunResult, error) {
				if m, err := ReadMarker(f.store); err != nil || m.ScanOnly {
					t.Errorf("marker before any process = %+v, %v; it claims a scan", m, err)
				}
				for _, ro := range c.readOnly {
					if _, err := ex.Run(ctx, ExecSpec{Path: tool.Path, ReadOnly: ro}); err != nil {
						return RunResult{}, err
					}
				}
				return RunResult{Lane: LaneDell, Outcome: OutcomeSuccess}, nil
			}
			f.run()
			if !slices.Equal(got, c.want) {
				t.Fatalf("scanOnly before each process = %v, want %v", got, c.want)
			}
		})
	}
}

// The tool's output file is no evidence: a marker without the record, as an
// older agent wrote it, keeps the hold even when it names the scan's file.
func TestAScanOrphanWithoutTheRecordKeepsItsSection(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), nil, false)
	m.ToolOutput = filepath.Join(filepath.Dir(m.ToolOutput), dellScanOut)
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	g := recoveryGuard(t, testCommandID)
	deps.Guard = g
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if _, active := g.Active(); !active {
		t.Fatal("a run not recorded as scan only released its section")
	}
}

// The scan can exit between the journal reading the open marker and recovery
// closing it. The closed marker must give the same result.
func TestAClosedScanOnlyMarkerStillSaysNothingWasApplied(t *testing.T) {
	n := agentStopsDuring(t, "/scan")
	n.toolRuns = false
	closed := n.recover(t)
	res, ok := closed.LostResult()
	if !ok || res.Outcome != OutcomeInterrupted || errCode(res) != "agent_restarted_before_install" || res.RebootRequired {
		t.Fatalf("result = %+v, %v", res, ok)
	}
}

// The section must not outlive the marker that names it: a release that fails,
// or an agent that ends in between, is tried again.
func TestAScanOnlySectionThatIsNotReleasedKeepsItsMarkerOpen(t *testing.T) {
	n := agentStopsDuring(t, "/scan")
	n.toolRuns = false
	busy := &recordingGuard{inner: n.guard, releaseErr: errors.New("guard lock busy")}
	n.deps.Guard = busy
	if err := RecoverInterrupted(n.deps); err == nil {
		t.Fatal("a section that was not released was reported settled")
	}
	if m, err := ReadMarker(n.store); err != nil || m.EndedAt != nil {
		t.Fatalf("marker = %+v, %v; closed over a section still held", m, err)
	}
	busy.releaseErr = nil
	if m := n.recover(t); m.EndedAt == nil {
		t.Fatalf("marker = %+v", m)
	}
	if s, active := n.guard.Active(); active {
		t.Fatalf("section = %+v", s)
	}
}

// What cannot be settled must not refuse every later run: a damaged
// verification file stays damaged, and past its TTL the section has ended by
// itself.
func TestAnInterruptedScanNeverBlocksRunsForGood(t *testing.T) {
	t.Run("damaged verification file", func(t *testing.T) {
		n := agentStopsDuring(t, "/scan")
		n.toolRuns = false
		if err := n.store.WriteFile(pendingFile, []byte("{not json")); err != nil {
			t.Fatal(err)
		}
		if m := n.recover(t); m.EndedAt == nil {
			t.Fatalf("marker = %+v; still open", m)
		}
		if s, active := n.guard.Active(); active {
			t.Fatalf("section = %+v", s)
		}
	})
	t.Run("section that never releases, past its TTL", func(t *testing.T) {
		n := agentStopsDuring(t, "/scan")
		n.toolRuns = false
		n.deps.Guard = &recordingGuard{inner: n.guard, releaseErr: errors.New("access denied")}
		m, err := ReadMarker(n.store)
		if err != nil {
			t.Fatal(err)
		}
		n.deps.Clock = &fixedClock{t: m.StartedAt.Add(flashguard.MaxTTL + time.Minute)}
		if m := n.recover(t); m.EndedAt == nil {
			t.Fatalf("marker = %+v; still open", m)
		}
	})
}
