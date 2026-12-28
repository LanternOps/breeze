package sessionbroker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// The agent path in these tests is fictional: nothing here may depend on a
// real install on the machine running the tests.
const testAgentExe = "/opt/breeze-test/bin/breeze-agent"

type fakeStaleProcs struct {
	mu         sync.Mutex
	helpers    []staleUserHelper
	scanErr    error
	scans      int
	stale      map[int]bool // pid -> still stale
	exitOnTerm bool         // Terminate makes the pid exit
	live       map[uint32]bool
	terminated []int
}

func (f *fakeStaleProcs) Scan(exes []string, max int) ([]staleUserHelper, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scans++
	if f.scanErr != nil {
		return nil, f.scanErr
	}
	out := f.helpers
	if len(out) > max {
		out = out[:max]
	}
	return slices.Clone(out), nil
}

func (f *fakeStaleProcs) IsStale(pid int, _ []string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stale[pid]
}

func (f *fakeStaleProcs) LiveHelper(uid uint32, _ []string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.live[uid]
}

func (f *fakeStaleProcs) Terminate(pid int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.terminated = append(f.terminated, pid)
	if f.exitOnTerm {
		f.stale[pid] = false
	}
	return nil
}

type relaunchCall struct {
	username, unit, exe string
	env                 []string
}

type fakeStaleSystemd struct {
	mu           sync.Mutex
	reachableErr map[uint32]error
	restartErr   error
	startErr     error
	reachChecks  int
	restarts     []string // user:unit
	starts       []relaunchCall
	// onRestart, when set, runs after a successful restart (to model the
	// unit's new process appearing).
	onRestart func(username, unit string)
}

func (f *fakeStaleSystemd) Reachable(_ context.Context, uid uint32, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reachChecks++
	return f.reachableErr[uid]
}

func (f *fakeStaleSystemd) RestartUnit(_ context.Context, username, unit string) error {
	f.mu.Lock()
	f.restarts = append(f.restarts, username+":"+unit)
	err, hook := f.restartErr, f.onRestart
	f.mu.Unlock()
	if err == nil && hook != nil {
		hook(username, unit)
	}
	return err
}

func (f *fakeStaleSystemd) StartRelaunch(_ context.Context, username, unit, exe string, env []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.starts = append(f.starts, relaunchCall{username, unit, exe, slices.Clone(env)})
	return f.startErr
}

func newTestRelauncher(procs *fakeStaleProcs, sd *fakeStaleSystemd) *staleUserHelperRelauncher {
	r := newStaleUserHelperRelauncher(procs, sd, testAgentExe)
	r.sleep = func(ctx context.Context, _ time.Duration) bool { return ctx.Err() == nil }
	return r
}

// captureSessionbrokerLog collects this package's log output for one test.
func captureSessionbrokerLog(t *testing.T) func() string {
	t.Helper()
	var mu sync.Mutex
	var lines []string
	prev := staleHelperLogf
	staleHelperLogf = func(level, msg string, kv ...any) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, fmt.Sprint(append([]any{level, msg}, kv...)...))
	}
	t.Cleanup(func() { staleHelperLogf = prev })
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.Join(lines, "\n")
	}
}

func TestStaleUserHelperAutostartHelperIsRelaunchedOnce(t *testing.T) {
	captureSessionbrokerLog(t)
	env := []string{"DISPLAY=:0", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus"}
	procs := &fakeStaleProcs{
		helpers:    []staleUserHelper{{PID: 4242, UID: 1000, Username: "alice", Env: env}},
		stale:      map[int]bool{4242: true},
		exitOnTerm: true,
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)

	if n := r.Plan(); n != 1 {
		t.Fatalf("Plan() = %d, want 1", n)
	}
	r.Relaunch(context.Background())

	if !reflect.DeepEqual(procs.terminated, []int{4242}) {
		t.Fatalf("terminated = %v, want [4242]", procs.terminated)
	}
	want := []relaunchCall{{"alice", "breeze-agent-user-relaunch-4242.service", testAgentExe, env}}
	if !reflect.DeepEqual(sd.starts, want) {
		t.Fatalf("starts = %+v, want %+v", sd.starts, want)
	}
	if len(sd.restarts) != 0 {
		t.Fatalf("restarts = %v, want none", sd.restarts)
	}
}

func TestStaleUserHelperRepeatedCallsAreBounded(t *testing.T) {
	captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers:    []staleUserHelper{{PID: 7, UID: 1000, Username: "alice"}},
		stale:      map[int]bool{7: true},
		exitOnTerm: true,
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	for range 3 {
		r.Plan()
		r.Relaunch(context.Background())
	}
	if procs.scans != 1 {
		t.Fatalf("scans = %d, want 1", procs.scans)
	}
	if len(sd.starts) != 1 {
		t.Fatalf("starts = %d, want 1", len(sd.starts))
	}
}

func TestStaleUserHelperSweepIsCapped(t *testing.T) {
	captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{stale: map[int]bool{}, exitOnTerm: true}
	for i := range maxStaleUserHelpers + 10 {
		pid := 100 + i
		procs.helpers = append(procs.helpers, staleUserHelper{PID: pid, UID: uint32(2000 + i), Username: fmt.Sprintf("u%d", i)})
		procs.stale[pid] = true
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())
	if len(sd.starts) != maxStaleUserHelpers {
		t.Fatalf("starts = %d, want %d", len(sd.starts), maxStaleUserHelpers)
	}
}

func TestStaleUserHelperUnitManagedHelperIsRestartedNotRelaunched(t *testing.T) {
	captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{
			{PID: 10, UID: 1000, Username: "alice", Unit: "breeze-agent-user.service"},
			// Same unit seen twice (e.g. a forked child): restarted once.
			{PID: 11, UID: 1000, Username: "alice", Unit: "breeze-agent-user.service"},
		},
		stale: map[int]bool{10: true, 11: true},
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())

	if !reflect.DeepEqual(sd.restarts, []string{"alice:breeze-agent-user.service"}) {
		t.Fatalf("restarts = %v, want one restart of the unit", sd.restarts)
	}
	if len(sd.starts) != 0 || len(procs.terminated) != 0 {
		t.Fatalf("unit-managed helper must not be stopped or relaunched: starts=%v terminated=%v", sd.starts, procs.terminated)
	}
}

func TestStaleUserHelperNoSecondHelperWhenUserAlreadyHasOne(t *testing.T) {
	captureSessionbrokerLog(t)
	// alice runs both the systemd user unit and an autostart helper (or
	// lingers with the unit enabled). Restarting the unit gives her a helper
	// on the new binary, so the autostart one is not relaunched beside it.
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{
			{PID: 21, UID: 1000, Username: "alice"},
			{PID: 20, UID: 1000, Username: "alice", Unit: "breeze-agent-user.service"},
		},
		stale:      map[int]bool{20: true, 21: true},
		exitOnTerm: true,
		live:       map[uint32]bool{},
	}
	sd := &fakeStaleSystemd{}
	sd.onRestart = func(string, string) {
		procs.mu.Lock()
		procs.live[1000] = true
		procs.mu.Unlock()
	}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())

	if len(sd.restarts) != 1 {
		t.Fatalf("restarts = %v, want 1", sd.restarts)
	}
	if len(sd.starts) != 0 {
		t.Fatalf("starts = %+v, want none (alice already has a helper)", sd.starts)
	}
	// The stale autostart helper is still stopped: left alone it would be
	// refused and exit anyway, and two helpers must not race for the slot.
	if !reflect.DeepEqual(procs.terminated, []int{21}) {
		t.Fatalf("terminated = %v, want [21]", procs.terminated)
	}
}

func TestStaleUserHelperUnreachableManagerLogsOnceAndLeavesHelper(t *testing.T) {
	logs := captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{
			{PID: 30, UID: 1000, Username: "alice"},
			{PID: 31, UID: 1000, Username: "alice"},
		},
		stale:      map[int]bool{30: true, 31: true},
		exitOnTerm: true,
	}
	sd := &fakeStaleSystemd{reachableErr: map[uint32]error{1000: ErrLinuxDesktopSpawnUnsupported}}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background()) // must not panic or return anything

	if len(procs.terminated) != 0 || len(sd.starts) != 0 {
		t.Fatalf("unreachable manager: terminated=%v starts=%v, want both empty", procs.terminated, sd.starts)
	}
	out := logs()
	if got := strings.Count(out, "next sign-in"); got != 1 {
		t.Fatalf("want exactly one next-sign-in log line for alice, got %d:\n%s", got, out)
	}
}

func TestStaleUserHelperDisabledOrRefusedHelperIsNotRelaunched(t *testing.T) {
	captureSessionbrokerLog(t)
	// Not stale (on the current binary, e.g. refused by policy and exiting
	// for its own reasons): the scan does not return it, so nothing acts.
	procs := &fakeStaleProcs{stale: map[int]bool{}}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	if n := r.Plan(); n != 0 {
		t.Fatalf("Plan() = %d, want 0", n)
	}
	r.Relaunch(context.Background())
	if len(sd.starts) != 0 || len(sd.restarts) != 0 || sd.reachChecks != 0 {
		t.Fatalf("no stale helper: starts=%v restarts=%v reachChecks=%d", sd.starts, sd.restarts, sd.reachChecks)
	}

	// The relaunch unit never restarts a helper that exits 2 (permanent
	// refusal: policy disabled, platform refused, identity), so a refused
	// replacement does not loop.
	argv := buildStaleHelperRelaunchArgv("alice", relaunchUnitName(1), testAgentExe, nil)
	if !slices.Contains(argv, "--property=RestartPreventExitStatus=2") {
		t.Fatalf("relaunch argv lacks RestartPreventExitStatus=2: %v", argv)
	}
}

func TestStaleUserHelperExitedBeforeRelaunchIsStillStarted(t *testing.T) {
	captureSessionbrokerLog(t)
	// Recorded before the broker listened, then refused and exited before
	// Relaunch ran: no signal, but the helper is still brought back.
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{{PID: 40, UID: 1000, Username: "alice"}},
		stale:   map[int]bool{40: false},
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())
	if len(procs.terminated) != 0 {
		t.Fatalf("terminated = %v, want none", procs.terminated)
	}
	if len(sd.starts) != 1 {
		t.Fatalf("starts = %d, want 1", len(sd.starts))
	}
}

func TestStaleUserHelperThatWillNotExitIsLeftAlone(t *testing.T) {
	captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{{PID: 50, UID: 1000, Username: "alice"}},
		stale:   map[int]bool{50: true}, // ignores SIGTERM
	}
	sd := &fakeStaleSystemd{}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())
	if len(sd.starts) != 0 {
		t.Fatalf("starts = %+v, want none while the old helper still runs", sd.starts)
	}
}

func TestStaleUserHelperUnitExistsMeansAlreadyRelaunched(t *testing.T) {
	logs := captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{{PID: 60, UID: 1000, Username: "alice"}},
		stale:   map[int]bool{60: false},
	}
	sd := &fakeStaleSystemd{startErr: fmt.Errorf("%w: Unit already exists", errStaleHelperUnitExists)}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())
	if strings.Contains(logs(), "WARN") {
		t.Fatalf("an existing relaunch unit is not a failure:\n%s", logs())
	}
}

func TestStaleUserHelperScanErrorIsLogged(t *testing.T) {
	logs := captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{scanErr: errors.New("boom")}
	r := newTestRelauncher(procs, &fakeStaleSystemd{})
	if n := r.Plan(); n != 0 {
		t.Fatalf("Plan() = %d, want 0", n)
	}
	r.Relaunch(context.Background())
	if !strings.Contains(logs(), "boom") {
		t.Fatalf("scan error not logged:\n%s", logs())
	}
}

// ---- parsing ----

func TestStaleExeTarget(t *testing.T) {
	exes := []string{testAgentExe}
	cases := map[string]bool{
		testAgentExe + " (deleted)":           true,
		testAgentExe:                          false,
		"/usr/bin/other (deleted)":            false,
		testAgentExe + ".old (deleted)":       false,
		testAgentExe + " (deleted) (deleted)": false,
	}
	for link, want := range cases {
		if got := staleExeTarget(link, exes); got != want {
			t.Errorf("staleExeTarget(%q) = %v, want %v", link, got, want)
		}
	}
}

func TestCmdlineIsUserHelper(t *testing.T) {
	cases := map[string]bool{
		testAgentExe + "\x00user-helper\x00":        true,
		testAgentExe + "\x00user-helper\x00--x\x00": true,
		testAgentExe + "\x00desktop-helper\x00":     false,
		testAgentExe + "\x00run\x00":                false,
		testAgentExe + "\x00":                       false,
		"":                                          false,
	}
	for c, want := range cases {
		if got := cmdlineIsUserHelper([]byte(c)); got != want {
			t.Errorf("cmdlineIsUserHelper(%q) = %v, want %v", c, got, want)
		}
	}
}

func TestStaleHelperUnitFromCgroup(t *testing.T) {
	cases := []struct {
		cgroup string
		want   string
	}{
		{"0::/user.slice/user-1000.slice/user@1000.service/app.slice/breeze-agent-user.service\n", "breeze-agent-user.service"},
		{"0::/user.slice/user-1000.slice/user@1000.service/app.slice/breeze-agent-user-relaunch-4242.service\n", "breeze-agent-user-relaunch-4242.service"},
		{"0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-breeze\\x2dagent\\x2duser@autostart.service\n", "app-breeze\\x2dagent\\x2duser@autostart.service"},
		// A desktop autostart scope: not a unit to restart.
		{"0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-breeze\\x2dagent\\x2duser-2211.scope\n", ""},
		// A session/compositor service holding it: never restarted.
		{"0::/user.slice/user-1000.slice/user@1000.service/session.slice/org.gnome.Shell@wayland.service\n", ""},
		// Another user's manager.
		{"0::/user.slice/user-1001.slice/user@1001.service/app.slice/breeze-agent-user.service\n", ""},
		// Outside any user manager (session scope).
		{"0::/user.slice/user-1000.slice/session-2.scope\n", ""},
		// Hybrid hierarchy: name=systemd line.
		{"12:cpu:/\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/breeze-agent-user.service\n", "breeze-agent-user.service"},
		{"0::/user.slice/user-1000.slice/user@1000.service/app.slice/breeze-agent-user-relaunch-x.service\n", ""},
	}
	for _, c := range cases {
		if got := staleHelperUnitFromCgroup([]byte(c.cgroup), 1000); got != c.want {
			t.Errorf("staleHelperUnitFromCgroup(%q) = %q, want %q", c.cgroup, got, c.want)
		}
	}
}

func TestFilterStaleHelperEnv(t *testing.T) {
	environ := strings.Join([]string{
		"HOME=/home/alice",
		"DISPLAY=:0",
		"DISPLAY=:9", // duplicate: first wins
		"WAYLAND_DISPLAY=wayland-0",
		"XAUTHORITY=/run/user/1000/.mutter-Xwaylandauth.X",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
		"XDG_SESSION_TYPE=wayland",
		"XDG_CURRENT_DESKTOP=ubuntu:GNOME",
		"XDG_SESSION_ID=2",
		"XDG_SESSION_CLASS=user",
		"LD_PRELOAD=/tmp/evil.so",
		"XDG_SESSION_DESKTOP=",
	}, "\x00") + "\x00"
	got := filterStaleHelperEnv([]byte(environ))
	want := []string{
		"DISPLAY=:0",
		"WAYLAND_DISPLAY=wayland-0",
		"XAUTHORITY=/run/user/1000/.mutter-Xwaylandauth.X",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
		"XDG_SESSION_TYPE=wayland",
		"XDG_CURRENT_DESKTOP=ubuntu:GNOME",
		"XDG_SESSION_ID=2",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("filterStaleHelperEnv = %v, want %v", got, want)
	}
	if got := filterStaleHelperEnv([]byte("DISPLAY=:0\nX=1\x00")); len(got) != 0 {
		t.Fatalf("control character kept: %v", got)
	}
}

func TestBuildStaleHelperRelaunchArgv(t *testing.T) {
	got := buildStaleHelperRelaunchArgv("alice", "breeze-agent-user-relaunch-7.service", testAgentExe, []string{"DISPLAY=:0"})
	want := []string{
		"-M", "alice@", "--user", "--collect", "--quiet",
		"--unit=breeze-agent-user-relaunch-7.service", "--service-type=exec",
		"--property=Restart=on-failure", "--property=RestartSec=10",
		"--property=RestartPreventExitStatus=2",
		"--setenv=DISPLAY=:0",
		"--", testAgentExe, "user-helper",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("argv = %v\nwant %v", got, want)
	}
}

// ---- the /proc scanner against a fake tree ----

func writeFakeProc(t *testing.T, root string, pid int, exeTarget, cmdline string, uid int, cgroup, environ string) {
	t.Helper()
	dir := filepath.Join(root, fmt.Sprint(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if exeTarget != "" {
		if err := os.Symlink(exeTarget, filepath.Join(dir, "exe")); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{
		"cmdline": cmdline,
		"status":  fmt.Sprintf("Name:\tbreeze-agent\nUid:\t%d\t%d\t%d\t%d\n", uid, uid, uid, uid),
		"cgroup":  cgroup,
		"environ": environ,
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestProcScannerFindsOnlyStaleUserHelpers(t *testing.T) {
	skipProcScannerOnWindows(t)
	root := t.TempDir()
	helperCmd := testAgentExe + "\x00user-helper\x00"
	scope := "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-breeze\\x2dagent\\x2duser-99.scope\n"
	unit := "0::/user.slice/user-1000.slice/user@1000.service/app.slice/breeze-agent-user.service\n"
	writeFakeProc(t, root, 100, testAgentExe+" (deleted)", helperCmd, 1000, scope, "DISPLAY=:0\x00HOME=/x\x00")
	writeFakeProc(t, root, 101, testAgentExe+" (deleted)", helperCmd, 1000, unit, "")
	writeFakeProc(t, root, 102, testAgentExe, helperCmd, 1000, scope, "")                                          // current binary
	writeFakeProc(t, root, 103, testAgentExe+" (deleted)", testAgentExe+"\x00run\x00", 0, "", "")                  // the old daemon
	writeFakeProc(t, root, 104, testAgentExe+" (deleted)", testAgentExe+"\x00desktop-helper\x00", 1000, scope, "") // desktop helper
	writeFakeProc(t, root, 105, "", helperCmd, 1000, scope, "")                                                    // zombie: no exe
	writeFakeProc(t, root, 106, testAgentExe+" (deleted)", helperCmd, 0, scope, "")                                // root: never
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}

	p := procScanner{root: root, lookupUser: func(uid uint32) (string, error) {
		if uid == 1000 {
			return "alice", nil
		}
		return "", errors.New("no such user")
	}}
	exes := []string{testAgentExe}
	got, err := p.Scan(exes, 10)
	if err != nil {
		t.Fatal(err)
	}
	slices.SortFunc(got, func(a, b staleUserHelper) int { return a.PID - b.PID })
	want := []staleUserHelper{
		{PID: 100, UID: 1000, Username: "alice", Env: []string{"DISPLAY=:0"}},
		{PID: 101, UID: 1000, Username: "alice", Unit: "breeze-agent-user.service"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Scan = %+v\nwant %+v", got, want)
	}
	if !p.IsStale(100, exes) || p.IsStale(102, exes) || p.IsStale(999, exes) {
		t.Fatal("IsStale wrong")
	}
	if !p.LiveHelper(1000, exes) || p.LiveHelper(1001, exes) {
		t.Fatal("LiveHelper wrong")
	}
	if got, _ := p.Scan(exes, 1); len(got) != 1 {
		t.Fatalf("Scan cap: got %d, want 1", len(got))
	}
}

func TestStaleUserHelperUnitRestartUnreachableLogsOncePerUser(t *testing.T) {
	logs := captureSessionbrokerLog(t)
	procs := &fakeStaleProcs{
		helpers: []staleUserHelper{
			{PID: 70, UID: 1000, Username: "alice", Unit: "breeze-agent-user.service"},
			{PID: 71, UID: 1000, Username: "alice", Unit: "app-breeze\\x2dagent\\x2duser@autostart.service"},
			{PID: 72, UID: 1000, Username: "alice"},
		},
		stale: map[int]bool{70: true, 71: true, 72: true},
	}
	sd := &fakeStaleSystemd{restartErr: fmt.Errorf("%w: Failed to connect to bus", ErrLinuxDesktopUserManagerUnavailable)}
	r := newTestRelauncher(procs, sd)
	r.Plan()
	r.Relaunch(context.Background())
	if len(sd.restarts) != 1 || sd.reachChecks != 0 || len(procs.terminated) != 0 {
		t.Fatalf("restarts=%v reachChecks=%d terminated=%v, want 1/0/none", sd.restarts, sd.reachChecks, procs.terminated)
	}
	if got := strings.Count(logs(), "next sign-in"); got != 1 {
		t.Fatalf("want one next-sign-in line, got %d:\n%s", got, logs())
	}
}

func TestProcScannerLogsHelpersItCannotAttribute(t *testing.T) {
	skipProcScannerOnWindows(t)
	logs := captureSessionbrokerLog(t)
	root := t.TempDir()
	helperCmd := testAgentExe + "\x00user-helper\x00"
	writeFakeProc(t, root, 200, testAgentExe+" (deleted)", helperCmd, 1001, "0::/x\n", "")
	p := procScanner{root: root, lookupUser: func(uint32) (string, error) { return "", errors.New("no such user") }}
	got, err := p.Scan([]string{testAgentExe}, 10)
	if err != nil || len(got) != 0 {
		t.Fatalf("Scan = %v, %v; want none", got, err)
	}
	if !strings.Contains(logs(), "could not resolve the user") {
		t.Fatalf("unattributable stale helper not logged:\n%s", logs())
	}
}

// The fake /proc tree needs symlinks, which Windows runners cannot create
// unprivileged; the scanner only runs on Linux.
func skipProcScannerOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake /proc tree needs symlinks")
	}
}
