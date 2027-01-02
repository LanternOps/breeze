package helper

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// statusPIDHarness is a Manager with one session whose status file was written
// by its user and names pid, plus the PIDs the Manager stops.
func statusPIDHarness(t *testing.T, key string, pid int) (*Manager, *sessionState, *[]int) {
	t.Helper()
	mgr, base := brandingHarness(t, key)
	state := newSessionState(key, base)
	mgr.sessions[key] = state
	writeStatus(t, state, fmt.Sprintf("version: 0.14.0\npid: %d\n", pid))
	var stopped []int
	mgr.stopIfOursFunc = func(pid int, _ string) (bool, error) { stopped = append(stopped, pid); return true, nil }
	orig := listHelperInstancesFunc
	listHelperInstancesFunc = func(string) ([]helperInstance, error) { return nil, nil }
	t.Cleanup(func() { listHelperInstancesFunc = orig })
	state.refreshPID()
	if state.pid != pid {
		t.Fatalf("setup: pid = %d, want %d", state.pid, pid)
	}
	return mgr, state, &stopped
}

func writeStatus(t *testing.T, state *sessionState, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(state.statusPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.statusPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func pinAs(owner string, err error) func(int) (string, func(), error) {
	return func(int) (string, func(), error) {
		if err != nil {
			return "", nil, err
		}
		return owner, func() {}, nil
	}
}

// The session's user writes the status file, so its PID is followed only into
// that user's own session.
func TestStatusPIDIsStoppedOnlyInItsOwnSession(t *testing.T) {
	for name, tc := range map[string]struct {
		pin  func(int) (string, func(), error)
		want []int
	}{
		"own session":     {pinAs("7", nil), []int{4242}},
		"other session":   {pinAs("8", nil), nil},
		"unknown session": {pinAs("", errSessionUnknown), nil},
		"no session key":  {pinAs("", nil), nil},
	} {
		t.Run(name, func(t *testing.T) {
			mgr, state, stopped := statusPIDHarness(t, "7", 4242)
			mgr.pinProcessFunc = tc.pin
			if err := mgr.ensureStoppedSession(state); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(*stopped, tc.want) {
				t.Fatalf("stopped %v, want %v", *stopped, tc.want)
			}
		})
	}
}

// A folder left by a signed-out or non-console session is swept on every
// heartbeat, with no chat gate.
func TestStaleSessionSweepLeavesOtherSessionsAlone(t *testing.T) {
	mgr, _, stopped := statusPIDHarness(t, "7", 4242)
	mgr.sessionEnumerator = &mockEnumerator{}
	mgr.pinProcessFunc = pinAs("8", nil)
	mgr.Apply(&Settings{Enabled: true})
	if len(*stopped) != 0 {
		t.Fatalf("the sweep of session 7 stopped %v in session 8", *stopped)
	}
}

// The PID the agent launched itself needs no such check, even when the session
// cannot be told, and it is stopped once when the status file names it too.
func TestSpawnedPIDStaysAuthoritative(t *testing.T) {
	mgr, state, stopped := statusPIDHarness(t, "7", 4242)
	mgr.pinProcessFunc = pinAs("", errSessionUnknown)
	state.spawnedPID = 4242
	if err := mgr.ensureStoppedSession(state); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*stopped, []int{4242}) {
		t.Fatalf("stopped %v, want the spawned PID once", *stopped)
	}
}

func TestSpawnedPIDIsStoppedWhenTheStatusFileNamesAnother(t *testing.T) {
	mgr, state, stopped := statusPIDHarness(t, "7", 4242)
	mgr.pinProcessFunc = pinAs("8", nil)
	state.spawnedPID = 5151
	if err := mgr.ensureStoppedSession(state); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*stopped, []int{5151}) {
		t.Fatalf("stopped %v, want only the spawned PID", *stopped)
	}
}

// The pin must outlast the stop, or the PID could pass to another process.
func TestStatusPIDIsPinnedUntilStopped(t *testing.T) {
	mgr, state, _ := statusPIDHarness(t, "7", 4242)
	var order []string
	mgr.pinProcessFunc = func(int) (string, func(), error) {
		order = append(order, "pin")
		return "7", func() { order = append(order, "release") }, nil
	}
	want := errors.New("access denied")
	mgr.stopIfOursFunc = func(int, string) (bool, error) { order = append(order, "stop"); return false, want }
	if err := mgr.ensureStoppedSession(state); !errors.Is(err, want) {
		t.Fatalf("err = %v, want the failed stop", err)
	}
	if !slices.Equal(order, []string{"pin", "stop", "release"}) {
		t.Fatalf("order = %v", order)
	}
}

func TestPinProcessUnknown(t *testing.T) {
	for _, pid := range []int{0, -1, 1 << 40} {
		if key, _, err := pinProcess(pid); err == nil || key != "" {
			t.Errorf("pinProcess(%d) = %q, %v; want an error", pid, key, err)
		}
	}
}

// A chat can hold back an update, a restart or the duplicate cleanup for
// idleTimeout at most after its last sign of life, whatever time the file says.
func TestFutureActivityIsNotAnActiveChat(t *testing.T) {
	for name, tc := range map[string]struct {
		at   time.Time
		idle bool
	}{
		"now":               {time.Now(), false},
		"small clock step":  {time.Now().Add(time.Minute), false},
		"far in the future": {time.Now().Add(24 * time.Hour), true},
		"long ago":          {time.Now().Add(-time.Hour), true},
		"missing":           {time.Time{}, true},
	} {
		t.Run(name, func(t *testing.T) {
			mgr, base := brandingHarness(t, "7")
			state := newSessionState("7", base)
			mgr.sessions["7"] = state
			writeStatus(t, state, "chat_active: true\nlast_activity: "+tc.at.UTC().Format(time.RFC3339)+"\n")
			if got := IsIdle(state.configPath); got != tc.idle {
				t.Errorf("IsIdle = %v, want %v", got, tc.idle)
			}
			if got := mgr.allSessionsIdle(); got != tc.idle {
				t.Errorf("allSessionsIdle = %v, want %v", got, tc.idle)
			}
		})
	}
}

// The version from the file is reported to the server when the binary's own
// cannot be read, so it has to look like one.
func TestStatusVersionMustLookLikeAVersion(t *testing.T) {
	for version, want := range map[string]string{
		"0.132.1":                        "0.132.1",
		"v0.132.2-dev.2":                 "v0.132.2-dev.2",
		`"0.1.0\nfake log line"`:         "",
		`"0.1.0 <b>"`:                    "",
		"1." + strings.Repeat("9", 4096): "",
	} {
		state := newSessionState("7", t.TempDir())
		writeStatus(t, state, "version: "+version+"\npid: 1\n")
		s, err := ReadStatus(state.configPath)
		if err != nil {
			t.Fatal(err)
		}
		if s.Version != want {
			t.Errorf("version %.20q read as %.20q, want %q", version, s.Version, want)
		}
	}
}
