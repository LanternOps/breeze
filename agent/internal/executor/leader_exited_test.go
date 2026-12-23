package executor

import (
	"errors"
	"os"
	"os/exec"
	"testing"
	"time"
)

// startedHelper is this test binary as a script leader that nobody waits for: it
// runs as long as its standard input is open.
func startedHelper(t *testing.T) (r *runningExecution, end func()) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestLeaderHelperProcess$")
	cmd.Env = append(os.Environ(), "BREEZE_TEST_LEADER=1")
	setProcessGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	r = newRunningExecution(time.Now(), ScriptTypeBash)
	r.beginStart(cmd, func() {})
	if err := startContained(r, cmd); err != nil {
		t.Fatal(err)
	}
	r.markStarted()
	t.Cleanup(func() {
		_ = stdin.Close()
		_ = cmd.Wait()
		releaseContainment(r)
	})
	return r, func() { _ = stdin.Close() }
}

func TestLeaderHelperProcess(*testing.T) {
	if os.Getenv("BREEZE_TEST_LEADER") == "" {
		return
	}
	_, _ = os.Stdin.Read(make([]byte, 1))
	os.Exit(3)
}

// #15086: between the end of a script and cmd.Wait noticing it, a kill meets a
// process that is over. Linux and Windows report such a kill as a success, so it
// has to be found out before: the script was not stopped.
func TestKillOfALeaderThatHasEndedStopsNothing(t *testing.T) {
	r, end := startedHelper(t)
	if leaderExited(r.command()) {
		t.Fatal("a process that runs is said to have ended")
	}
	end()
	for deadline := time.Now().Add(30 * time.Second); !leaderExited(r.command()); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("a process that ended is said to run")
		}
	}
	for _, grace := range []int{0, 1} {
		if err := terminateProcessTree(r, grace); !errors.Is(err, os.ErrProcessDone) {
			t.Errorf("grace %d: %v, want os.ErrProcessDone", grace, err)
		}
	}
	if state, err := r.command().Process.Wait(); err != nil || state.ExitCode() != 3 {
		t.Errorf("it ended with %v (%v), want its own exit code 3", state, err)
	}
}

func TestKillOfARunningLeaderIsAKill(t *testing.T) {
	r, _ := startedHelper(t)
	if err := terminateProcessTree(r, 0); err != nil {
		t.Fatal(err)
	}
	if state, err := r.command().Process.Wait(); err != nil || state.ExitCode() == 3 {
		t.Errorf("it ended with %v (%v)", state, err)
	}
}
