//go:build linux

package agentapp

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// These tests run blocks of install-linux.sh for real against a temp
// directory. #13234: the installer copied the new agent over
// /usr/local/bin/breeze-agent in place while a signed-in user's autostarted
// `breeze-agent user-helper` was still executing it. Linux refuses to open a
// running executable for writing (ETXTBSY, "Text file busy"), so `cp` failed
// and `set -e` aborted the upgrade part-way. Only a rename onto the path works
// while the old file is running: the process keeps its inode.

const (
	binaryInstallBegin = "# BEGIN BREEZE BINARY INSTALL\n"
	binaryInstallEnd   = "# END BREEZE BINARY INSTALL\n"
	helperScanBegin    = "# BEGIN BREEZE STALE USER HELPER SCAN\n"
	helperScanEnd      = "# END BREEZE STALE USER HELPER SCAN\n"
)

func scriptBlock(t *testing.T, begin, end string) string {
	t.Helper()
	text := readInstallScript(t)
	from, to := strings.Index(text, begin), strings.Index(text, end)
	if from < 0 || to < 0 || to < from {
		t.Fatalf("%s lacks the block %q", installLinuxScript, strings.TrimSpace(begin))
	}
	return text[from:to]
}

// runScriptBlock runs one block of the installer under bash (the script's own
// shebang) with errexit on, the way the installer runs it.
func runScriptBlock(t *testing.T, block, call string) (string, error) {
	t.Helper()
	cmd := exec.Command("bash", "-c", "set -euo pipefail\n"+block+"\n"+call+"\n")
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func copyExecutable(t *testing.T, src, dst string) {
	t.Helper()
	data, err := os.ReadFile(src)
	if err != nil {
		t.Skipf("%s unavailable: %v", src, err)
	}
	if err := os.WriteFile(dst, data, 0o755); err != nil {
		t.Fatal(err)
	}
}

func lookPathOrSkip(t *testing.T, name string) string {
	t.Helper()
	p, err := exec.LookPath(name)
	if err != nil {
		t.Skipf("%s not on PATH: %v", name, err)
	}
	return p
}

// startRunning runs `target script` in dir, where target is a copy of bash and
// script is a file named script that blocks opening a FIFO, so the process
// stays up with argv[1] == script and /proc/<pid>/exe == target. It returns
// once the kernel reports the process executing target and still running.
//
// bash, not a coreutils program: multi-call coreutils builds (uutils on
// Ubuntu 26.04, busybox) choose the utility from the executable's own name,
// so a copy named breeze-agent exits at once.
func startRunning(t *testing.T, target, dir, script string) *exec.Cmd {
	t.Helper()
	fifo := filepath.Join(dir, script+".wait")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, script), []byte("read -r _ < "+shellQuote(fifo)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(target, script)
	cmd.Dir = dir
	if err := cmd.Start(); err != nil {
		t.Fatalf("start %s: %v", target, err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	exeLink := "/proc/" + strconv.Itoa(cmd.Process.Pid) + "/exe"
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got, err := os.Readlink(exeLink); err == nil && got == target {
			// A process that exits right away is briefly visible too; make
			// sure this one stays up (a zombie's exe link is unreadable).
			time.Sleep(200 * time.Millisecond)
			if got, err := os.Readlink(exeLink); err != nil || got != target {
				t.Fatalf("%s %v exited right after starting (exe now %q, %v)", target, cmd.Args, got, err)
			}
			return cmd
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s never started executing %s", exeLink, target)
	return nil
}

func leftoverEntries(t *testing.T, dir string, keep ...string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	kept := map[string]bool{}
	for _, k := range keep {
		kept[k] = true
	}
	var extra []string
	for _, e := range entries {
		if !kept[e.Name()] {
			extra = append(extra, e.Name())
		}
	}
	return extra
}

func TestInstallLinuxScriptReplacesARunningBinary(t *testing.T) {
	block := scriptBlock(t, binaryInstallBegin, binaryInstallEnd)
	dir := t.TempDir()
	target := filepath.Join(dir, "breeze-agent")
	copyExecutable(t, lookPathOrSkip(t, "bash"), target)
	running := startRunning(t, target, t.TempDir(), "600")

	src := filepath.Join(t.TempDir(), "breeze-agent")
	copyExecutable(t, lookPathOrSkip(t, "true"), src)
	want, _ := os.ReadFile(src)

	call := "stage_binary " + shellQuote(src) + " " + shellQuote(target) +
		"\ncommit_staged_binary \"$STAGED_PATH\" " + shellQuote(target)
	if out, err := runScriptBlock(t, block, call); err != nil {
		t.Fatalf("replacing a running binary failed (#13234): %v\n%s", err, out)
	}

	got, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("target does not hold the new binary (err=%v)", err)
	}
	info, err := os.Stat(target)
	if err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("target mode = %v, %v; want 0755", info.Mode(), err)
	}
	// The running process keeps its old inode and is untouched.
	if err := running.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("the running process did not survive the replace: %v", err)
	}
	exe, _ := os.Readlink("/proc/" + strconv.Itoa(running.Process.Pid) + "/exe")
	if exe != target+" (deleted)" {
		t.Fatalf("running process exe = %q; want the replaced inode %q", exe, target+" (deleted)")
	}
	if extra := leftoverEntries(t, dir, "breeze-agent"); len(extra) != 0 {
		t.Fatalf("temporary files left beside the target: %v", extra)
	}
}

func TestInstallLinuxScriptFailedStageLeavesTargetAndNoTempFile(t *testing.T) {
	block := scriptBlock(t, binaryInstallBegin, binaryInstallEnd)
	dir := t.TempDir()
	target := filepath.Join(dir, "breeze-agent")
	if err := os.WriteFile(target, []byte("#!/bin/sh\n# old\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(t.TempDir(), "absent")

	// The installer's EXIT trap calls cleanup_staged_binaries; do the same.
	call := "trap cleanup_staged_binaries EXIT\nstage_binary " + shellQuote(missing) + " " + shellQuote(target)
	if out, err := runScriptBlock(t, block, call); err == nil {
		t.Fatalf("staging a missing source must fail: %s", out)
	}
	if got, _ := os.ReadFile(target); string(got) != "#!/bin/sh\n# old\n" {
		t.Fatalf("a failed stage touched the installed binary: %q", got)
	}
	if extra := leftoverEntries(t, dir, "breeze-agent"); len(extra) != 0 {
		t.Fatalf("a failed stage left temporary files: %v", extra)
	}
}

// A later stage failing must not leave an earlier staged copy behind: the
// installer stages every binary before replacing any, and its EXIT trap
// removes whatever was staged but never renamed.
func TestInstallLinuxScriptTrapRemovesEarlierStagedCopies(t *testing.T) {
	block := scriptBlock(t, binaryInstallBegin, binaryInstallEnd)
	dir := t.TempDir()
	agent := filepath.Join(dir, "breeze-agent")
	watchdog := filepath.Join(dir, "breeze-watchdog")
	for _, p := range []string{agent, watchdog} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n# old\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	src := filepath.Join(t.TempDir(), "new")
	copyExecutable(t, lookPathOrSkip(t, "true"), src)
	missing := filepath.Join(t.TempDir(), "absent")

	call := "trap cleanup_staged_binaries EXIT\n" +
		"stage_binary " + shellQuote(src) + " " + shellQuote(agent) + "\n" +
		"stage_binary " + shellQuote(missing) + " " + shellQuote(watchdog)
	if out, err := runScriptBlock(t, block, call); err == nil {
		t.Fatalf("the second stage must fail: %s", out)
	}
	for _, p := range []string{agent, watchdog} {
		if got, _ := os.ReadFile(p); string(got) != "#!/bin/sh\n# old\n" {
			t.Fatalf("%s was changed by a failed install: %q", p, got)
		}
	}
	if extra := leftoverEntries(t, dir, "breeze-agent", "breeze-watchdog"); len(extra) != 0 {
		t.Fatalf("staged copies left behind after a failed install: %v", extra)
	}
}

func TestInstallLinuxScriptFindsUserHelpersRunningTheReplacedBinary(t *testing.T) {
	install := scriptBlock(t, binaryInstallBegin, binaryInstallEnd)
	scan := scriptBlock(t, helperScanBegin, helperScanEnd)
	dir := t.TempDir()
	target := filepath.Join(dir, "breeze-agent")
	// A stand-in for `breeze-agent user-helper`: argv[1] == "user-helper".
	copyExecutable(t, lookPathOrSkip(t, "bash"), target)
	helper := startRunning(t, target, t.TempDir(), "user-helper")
	// Same binary, other first argument: never a user helper.
	startRunning(t, target, t.TempDir(), "other")

	scanCall := "stale_user_helper_pids " + shellQuote(target)
	out, err := runScriptBlock(t, scan, scanCall)
	if err != nil {
		t.Fatalf("scan: %v\n%s", err, out)
	}
	if strings.TrimSpace(out) != "" {
		t.Fatalf("a helper running the CURRENT binary is not stale; scan printed %q", out)
	}

	src := filepath.Join(t.TempDir(), "new")
	copyExecutable(t, lookPathOrSkip(t, "true"), src)
	replace := "stage_binary " + shellQuote(src) + " " + shellQuote(target) +
		"\ncommit_staged_binary \"$STAGED_PATH\" " + shellQuote(target)
	if out, err := runScriptBlock(t, install, replace); err != nil {
		t.Fatalf("replace: %v\n%s", err, out)
	}

	out, err = runScriptBlock(t, scan, scanCall)
	if err != nil {
		t.Fatalf("scan: %v\n%s", err, out)
	}
	if got, want := strings.Fields(out), []string{strconv.Itoa(helper.Process.Pid)}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("stale helpers = %v; want %v", got, want)
	}
}

const (
	helperRestartBegin = "# BEGIN BREEZE USER HELPER RESTART\n"
	helperRestartEnd   = "# END BREEZE USER HELPER RESTART\n"
)

// helperRestartFixture is a stale `breeze-agent user-helper` (a bash copy
// whose file has since been replaced) plus stub systemctl/systemd-run on PATH
// that log their arguments. relaunchUnitLoaded makes the stub report the
// relaunch unit as already loaded, as when the agent (#13367) relaunched the
// helper first.
type helperRestartFixture struct {
	target, stubDir, callLog string
	helper                   *exec.Cmd
}

func newHelperRestartFixture(t *testing.T, relaunchUnitLoaded bool) *helperRestartFixture {
	t.Helper()
	f := &helperRestartFixture{stubDir: t.TempDir()}
	f.target = filepath.Join(t.TempDir(), "breeze-agent")
	f.callLog = filepath.Join(f.stubDir, "calls")
	bash := lookPathOrSkip(t, "bash")
	copyExecutable(t, bash, f.target)
	f.helper = startRunning(t, f.target, t.TempDir(), "user-helper")

	loadState := "not-found"
	if relaunchUnitLoaded {
		loadState = "loaded"
	}
	systemctl := "#!/bin/sh\necho \"systemctl $*\" >> " + shellQuote(f.callLog) + "\n" +
		"case \"$*\" in *' show '*LoadState*) echo " + loadState + " ;; esac\nexit 0\n"
	systemdRun := "#!/bin/sh\necho \"systemd-run $*\" >> " + shellQuote(f.callLog) + "\nexit 0\n"
	for name, body := range map[string]string{"systemctl": systemctl, "systemd-run": systemdRun} {
		if err := os.WriteFile(filepath.Join(f.stubDir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Replace the helper's binary: it now runs the "(deleted)" inode.
	install := scriptBlock(t, binaryInstallBegin, binaryInstallEnd)
	replace := "stage_binary " + shellQuote(bash) + " " + shellQuote(f.target) +
		"\ncommit_staged_binary \"$STAGED_PATH\" " + shellQuote(f.target)
	if out, err := runScriptBlock(t, install, replace); err != nil {
		t.Fatalf("replace: %v\n%s", err, out)
	}
	return f
}

// run plans and performs the helper restarts the way the installer does.
func (f *helperRestartFixture) run(t *testing.T) (output, calls string) {
	t.Helper()
	block := scriptBlock(t, helperScanBegin, helperScanEnd) + scriptBlock(t, helperRestartBegin, helperRestartEnd)
	script := "set -euo pipefail\nexport PATH=" + shellQuote(f.stubDir) + ":\"$PATH\"\nBINARY=" + shellQuote(f.target) + "\n" +
		block + "\nplan_user_helper_restarts\nrestart_user_helpers\n"
	out, err := exec.Command("bash", "-c", script).CombinedOutput()
	if err != nil {
		t.Fatalf("helper restart failed: %v\n%s", err, out)
	}
	logged, _ := os.ReadFile(f.callLog)
	return string(out), string(logged)
}

func TestInstallLinuxScriptRelaunchNeverLoopsARefusedHelper(t *testing.T) {
	f := newHelperRestartFixture(t, false)
	out, calls := f.run(t)
	unit := "--unit=breeze-agent-user-relaunch-" + strconv.Itoa(f.helper.Process.Pid) + ".service"
	var relaunch string
	for line := range strings.SplitSeq(calls, "\n") {
		if strings.HasPrefix(line, "systemd-run ") {
			relaunch = line
		}
	}
	if relaunch == "" {
		t.Fatalf("the stale helper was not relaunched\noutput: %s\ncalls: %s", out, calls)
	}
	// Exit 2 is the helper's permanent-refusal code; without this the
	// transient unit restarts a refused helper every 10 s forever. Same
	// properties as the agent's relaunch (#13367).
	for _, want := range []string{unit, "--service-type=exec", "--property=Restart=on-failure",
		"--property=RestartSec=10", "--property=RestartPreventExitStatus=2", "-- " + f.target + " user-helper"} {
		if !strings.Contains(relaunch, want) {
			t.Errorf("relaunch lacks %q: %s", want, relaunch)
		}
	}
}

func TestInstallLinuxScriptSkipsAHelperTheAgentAlreadyRelaunched(t *testing.T) {
	f := newHelperRestartFixture(t, true)
	out, calls := f.run(t)
	if strings.Contains(calls, "systemd-run ") {
		t.Errorf("relaunched again over an existing relaunch unit: %s", calls)
	}
	if strings.Contains(out, "Warning") {
		t.Errorf("an already-relaunched helper must not produce a warning: %s", out)
	}
	if !strings.Contains(out, "already") {
		t.Errorf("expected a neutral 'already restarted' line, got: %s", out)
	}
}

func TestInstallLinuxScriptSkipsWhenAHelperAlreadyRunsTheNewBinary(t *testing.T) {
	f := newHelperRestartFixture(t, false)
	// A helper for the same user on the NEW binary (started by the agent, or
	// by the user's unit) is already there.
	startRunning(t, f.target, t.TempDir(), "user-helper")
	out, calls := f.run(t)
	if strings.Contains(calls, "systemd-run ") {
		t.Errorf("started a second helper beside one on the new binary: %s", calls)
	}
	if strings.Contains(out, "Warning") || !strings.Contains(out, "already") {
		t.Errorf("expected a neutral 'already' line and no warning, got: %s", out)
	}
}
