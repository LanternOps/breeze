package procident

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// fakeProc points HOST_PROC at a directory holding this process's real stat
// file, and returns that directory and this process's id.
func fakeProc(t *testing.T) (dir string, pid int32) {
	t.Helper()
	pid = int32(os.Getpid())
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(int(pid)), "stat"))
	if err != nil {
		t.Skipf("no procfs: %v", err)
	}
	dir = t.TempDir()
	t.Setenv("HOST_PROC", dir)
	writeStat(t, dir, pid, string(stat))
	// gopsutil reads btime here first and gives up on the boot time, silently,
	// when it is missing. The value itself is not used.
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte("btime 1700000000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, pid
}

func writeStat(t *testing.T, dir string, pid int32, stat string) {
	t.Helper()
	p := filepath.Join(dir, strconv.Itoa(int(pid)))
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, "stat"), []byte(stat), 0o600); err != nil {
		t.Fatal(err)
	}
}

// writeUptime sets the uptime from which gopsutil works out the boot time
// (wall clock minus uptime).
func writeUptime(t *testing.T, dir string, up time.Duration) {
	t.Helper()
	line := fmt.Sprintf("%.2f 0.00\n", up.Seconds())
	if err := os.WriteFile(filepath.Join(dir, "uptime"), []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A live process keeps its identity when the boot time worked out from the
// wall clock moves, as it does by rounding and by any clock change.
func TestAliveWhenTheBootTimeMoves(t *testing.T) {
	dir, pid := fakeProc(t)
	writeUptime(t, dir, 1000*time.Second)
	ref, err := Of(pid)
	if err != nil || ref.CreatedMs == 0 {
		t.Fatalf("Of(self) = %+v, %v", ref, err)
	}
	for _, shift := range []time.Duration{time.Second, -time.Second, time.Hour} {
		writeUptime(t, dir, 1000*time.Second+shift)
		if alive, err := Alive(ref); err != nil || !alive {
			t.Errorf("boot time moved by %v: Alive(self) = %v, %v", -shift, alive, err)
		}
	}
}

// statLine is a stat line for a process called name that started at ticks.
func statLine(name, ticks string) string {
	return "42 (" + name + ") S 1 42 42 0 -1 4194304 1 2 3 4 5 6 7 8 20 0 1 0 " + ticks + " 1000 200\n"
}

func TestParseStartTicks(t *testing.T) {
	for _, tc := range []struct {
		name, stat string
		want       int64
		ok         bool
	}{
		{"plain name", statLine("sleep", "15057"), 15057, true},
		{"spaces and brackets", statLine("a) b (c", "15057"), 15057, true},
		{"a name that looks like fields", statLine("x) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 999 (y", "7"), 7, true},
		{"empty", "", 0, false},
		{"no command name", "42 S 1 42", 0, false},
		{"cut off before the start time", "42 (sleep) S 1 42 42 0 -1 4194304 1 2 3 4 5 6 7 8 20 0 1 0", 0, false},
		{"not a number", statLine("sleep", "soon"), 0, false},
		{"negative", statLine("sleep", "-1"), 0, false},
		{"too large for milliseconds", statLine("sleep", "9223372036854775807"), 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseStartTicks([]byte(tc.stat))
			if (err == nil) != tc.ok || got != tc.want {
				t.Fatalf("parseStartTicks(%q) = %d, %v", tc.stat, got, err)
			}
		})
	}
}

// The process exists but its start time cannot be read: no answer, so alive.
func TestUnreadableStatReadsAliveWithAnError(t *testing.T) {
	dir, pid := fakeProc(t)
	ref, err := Of(pid)
	if err != nil {
		t.Fatal(err)
	}
	check := func(what string) {
		t.Helper()
		if alive, err := Alive(ref); err == nil || !alive {
			t.Errorf("%s: Alive = %v, %v", what, alive, err)
		}
		if got, err := Of(pid); err == nil || got != (Ref{PID: pid}) {
			t.Errorf("%s: Of = %+v, %v", what, got, err)
		}
	}
	writeStat(t, dir, pid, "garbage")
	check("garbage stat")
	if err := os.Remove(filepath.Join(dir, strconv.Itoa(int(pid)), "stat")); err != nil {
		t.Fatal(err)
	}
	check("missing stat")
}

// A process that exits after it was seen to exist is gone, not an error.
func TestExitBetweenTheReadsIsGone(t *testing.T) {
	dir, pid := fakeProc(t)
	ref, err := Of(pid)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, strconv.Itoa(int(pid)), "stat")); err != nil {
		t.Fatal(err)
	}
	real := pidExists
	t.Cleanup(func() { pidExists = real })
	calls := 0
	pidExists = func(int32) (bool, error) { calls++; return calls == 1, nil }
	if alive, err := Alive(ref); err != nil || alive || calls != 2 {
		t.Fatalf("Alive = %v, %v after %d existence checks", alive, err, calls)
	}
}

// The id now belongs to a process that started later in the same boot.
func TestReusedIDWithALaterStartIsGone(t *testing.T) {
	dir, pid := fakeProc(t)
	writeStat(t, dir, pid, statLine("old", "1"))
	ref, err := Of(pid)
	if err != nil || ref.CreatedMs != 10 {
		t.Fatalf("Of = %+v, %v; want one tick, 10 ms", ref, err)
	}
	writeStat(t, dir, pid, statLine("new", "2"))
	if alive, err := Alive(ref); err != nil || alive {
		t.Fatalf("Alive(reused id) = %v, %v", alive, err)
	}
}

// A value an older build stored counts from the epoch and cannot be compared.
// While a process has the id it reads as alive with an error; a process that
// does not exist is gone whatever was stored.
func TestEpochValueCannotEndASection(t *testing.T) {
	self, err := Self()
	if err != nil {
		t.Fatal(err)
	}
	self.CreatedMs = time.Now().UnixMilli()
	if alive, err := Alive(self); err == nil || !alive {
		t.Fatalf("Alive(epoch value) = %v, %v", alive, err)
	}
	real := pidExists
	t.Cleanup(func() { pidExists = real })
	pidExists = func(int32) (bool, error) { return false, nil }
	if alive, err := Alive(self); err != nil || alive {
		t.Fatalf("Alive(epoch value, no process) = %v, %v", alive, err)
	}
}
