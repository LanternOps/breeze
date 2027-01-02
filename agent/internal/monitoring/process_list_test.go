package monitoring

import (
	"errors"
	"os"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v3/process"
)

// stubPids replaces the process listing and returns how often it was read.
func stubPids(t *testing.T, list func(call int) ([]int32, error)) *int {
	t.Helper()
	calls := 0
	orig := listPids
	listPids = func() ([]int32, error) {
		calls++
		return list(calls)
	}
	t.Cleanup(func() { listPids = orig })
	return &calls
}

func self(t *testing.T) (pid int32, name string) {
	t.Helper()
	pid = int32(os.Getpid())
	name, err := (&process.Process{Pid: pid}).Name()
	if err != nil {
		t.Fatalf("read own process name: %v", err)
	}
	return pid, name
}

func processWatches(names ...string) []WatchConfig {
	watches := make([]WatchConfig, len(names))
	for i, name := range names {
		watches[i] = WatchConfig{WatchType: WatchTypeProcess, Name: name}
	}
	return watches
}

func runCycle(m *Monitor, watches []WatchConfig) []CheckResult {
	var got []CheckResult
	m.sendResults = func(r []CheckResult) { got = r }
	m.config = MonitorConfig{Watches: watches}
	m.runChecks()
	return got
}

func TestCycleListsProcessesOnce(t *testing.T) {
	pid, name := self(t)
	calls := stubPids(t, func(int) ([]int32, error) { return []int32{pid}, nil })
	m := New(nil)
	watches := processWatches(name, "__breeze_missing__", name, "__breeze_missing_2__")

	for cycle := 1; cycle <= 2; cycle++ {
		got := runCycle(m, watches)
		if *calls != cycle {
			t.Fatalf("after cycle %d: listed processes %d times, want %d", cycle, *calls, cycle)
		}
		for i, want := range []CheckStatus{StatusRunning, StatusNotFound, StatusRunning, StatusNotFound} {
			if got[i].Status != want {
				t.Errorf("cycle %d watch %d: status %q, want %q", cycle, i, got[i].Status, want)
			}
		}
		if got[0].Pid != int(pid) || got[0].MemoryMb <= 0 {
			t.Errorf("cycle %d: running result = %+v, want pid %d with memory", cycle, got[0], pid)
		}
	}
}

func TestCycleListsAgainAfterRestart(t *testing.T) {
	pid, name := self(t)
	restarted := false
	calls := stubPids(t, func(int) ([]int32, error) {
		if restarted {
			return []int32{pid}, nil
		}
		return nil, nil
	})
	origCheck, origRestart := serviceCheck, serviceRestart
	t.Cleanup(func() { serviceCheck, serviceRestart = origCheck, origRestart })
	serviceCheck = func(string) CheckResult { return CheckResult{Status: StatusStopped} }
	serviceRestart = func(string) error { restarted = true; return nil }

	watches := processWatches(name, "svc", name)
	watches[1] = WatchConfig{WatchType: WatchTypeService, Name: "svc", AutoRestart: true, MaxRestartAttempts: 1}
	got := runCycle(New(nil), watches)

	if got[0].Status != StatusNotFound || got[2].Status != StatusRunning {
		t.Errorf("before restart %q, after %q; want not_found, running", got[0].Status, got[2].Status)
	}
	if *calls != 2 {
		t.Errorf("listed processes %d times, want 2", *calls)
	}
}

func TestListErrorAffectsOnlyTheWatchThatMetIt(t *testing.T) {
	pid, name := self(t)
	stubPids(t, func(call int) ([]int32, error) {
		if call == 1 {
			return nil, errors.New("boom")
		}
		return []int32{pid}, nil
	})

	got := runCycle(New(nil), processWatches(name, name))
	if got[0].Status != StatusError || got[0].Details["error"] != "boom" {
		t.Errorf("first watch = %+v, want the listing error", got[0])
	}
	if got[1].Status != StatusRunning {
		t.Errorf("second watch status %q, want running", got[1].Status)
	}
}

func TestStaleMatchIsLookedUpAgain(t *testing.T) {
	pid, name := self(t)
	key := normalizeProcessName(name)
	const gonePid = 1<<31 - 4 // above any real pid

	calls := stubPids(t, func(int) ([]int32, error) { return []int32{pid}, nil })
	l := processList{pids: map[string][]int32{key: {gonePid}}, readAt: time.Now()}
	if got := l.check(name); got.Status != StatusRunning || got.Pid != int(pid) {
		t.Errorf("restarted under a new pid: %+v, want running as %d", got, pid)
	}

	// The pid now belongs to a process with another name.
	l = processList{pids: map[string][]int32{"other": {pid}}, readAt: time.Now()}
	if got := l.check("other"); got.Status != StatusNotFound {
		t.Errorf("reused pid: status %q, want not_found", got.Status)
	}
	if *calls != 2 {
		t.Errorf("listed processes %d times, want 2", *calls)
	}
}

func TestOldListIsReadAgain(t *testing.T) {
	pid, name := self(t)
	stubPids(t, func(int) ([]int32, error) { return []int32{pid}, nil })
	l := processList{pids: map[string][]int32{}, readAt: time.Now().Add(-2 * maxProcessListAge)}
	if got := l.check(name); got.Status != StatusRunning {
		t.Errorf("status %q, want running", got.Status)
	}
}
