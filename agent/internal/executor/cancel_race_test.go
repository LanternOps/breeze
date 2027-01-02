//go:build !windows

package executor

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// #15086: a cancel that comes as the script ends says what happened. The
// script's own result and the answer to the cancel must tell one story: a script
// that ended by itself was not stopped, whatever was asked for in the meantime.
func TestCancelOfAScriptThatJustEndedTellsTheSameStoryAsItsResult(t *testing.T) {
	skipWithoutBash(t)
	for _, tc := range []struct{ exit, grace int }{{0, 0}, {0, 1}, {3, 0}} {
		exit, grace := tc.exit, tc.grace
		t.Run(fmt.Sprintf("exit %d, grace %d", exit, grace), func(t *testing.T) {
			e := newTestExecutor()
			ended, stopped := 0, 0
			for i := range 150 {
				id := fmt.Sprintf("race-%d", i)
				done := make(chan *ScriptResult, 1)
				go func() {
					r, _ := e.Execute(ScriptExecution{ID: id, ScriptType: ScriptTypeBash, Script: fmt.Sprintf("exit %d\n", exit), Timeout: 60})
					done <- r
				}()
				// A run takes some 5 ms: the cancels are spread over it and what follows.
				time.Sleep(time.Duration(i%100) * 100 * time.Microsecond)
				e.mu.Lock()
				r := e.running[id]
				e.mu.Unlock()
				if r == nil || !r.hasStarted() {
					<-done // not begun, or forgotten: other tests are about those
					continue
				}
				outcome, err := e.Cancel(id, "cc", grace)
				if err != nil {
					t.Fatal(err)
				}
				res := <-done
				if res.Error == "execution cancelled" {
					stopped++
					if outcome != CancelTerminated || !res.Cancelled {
						t.Errorf("%d: stopped by the cancel, which answers %q (marked: %v)", i, outcome, res.Cancelled)
					}
					continue
				}
				ended++
				if res.ExitCode != exit || res.Error != "" {
					t.Errorf("%d: exit code %d, error %q", i, res.ExitCode, res.Error)
				}
				if outcome != CancelNotFound || res.Cancelled {
					t.Errorf("%d: ended by itself, and the cancel answers %q (marked: %v)", i, outcome, res.Cancelled)
				}
			}
			t.Logf("%d ended by themselves, %d stopped", ended, stopped)
		})
	}
}

// A script killed at its timeout can have a child in a session of its own, which the
// kill does not reach and which holds the output open. A cancel in that time did
// not stop the script: the timeout did.
func TestCancelWhileTheOutputOfATimedOutScriptIsHeld(t *testing.T) {
	skipWithoutBash(t)
	if _, err := exec.LookPath("perl"); err != nil {
		t.Skip("needs perl to start a session")
	}
	pidFile := t.TempDir() + "/pid"
	e := newTestExecutor()
	done := make(chan *ScriptResult, 1)
	go func() {
		r, _ := e.Execute(ScriptExecution{ID: "late", ScriptType: ScriptTypeBash, Timeout: 3, Script: fmt.Sprintf(
			`perl -e 'use POSIX; POSIX::setsid() > 0 or die; open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "60"' %q &
for _ in $(seq 1 600); do sleep 0.1; done
`, pidFile)})
		done <- r
	}()
	waitForNonEmptyFile(t, pidFile)
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	child, err := strconv.Atoi(string(raw))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	r := waitForRunning(t, e, "late")
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if _, kill, _, _ := r.killOutcome(); kill != notKilled {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the script was not killed at its timeout")
		}
	}
	select {
	case res := <-done:
		t.Fatalf("setup: the run ended before the cancel: %+v", res)
	default:
	}
	outcome, err := e.Cancel("late", "cc", 0)
	if err != nil {
		t.Fatal(err)
	}
	res := <-done
	if outcome != CancelNotFound || res.Cancelled || res.CancelledByCommandID != "" || !strings.Contains(res.Error, "timed out") {
		t.Fatalf("the cancel answers %q, the result is %+v", outcome, res)
	}
}

// A script that has ended may have left a child that holds its output open. The run
// lasts until cmd.WaitDelay then, and a cancel in that time finds nothing to stop.
func TestCancelWhileAChildHoldsTheOutputOfAnEndedScript(t *testing.T) {
	skipWithoutBash(t)
	ended := t.TempDir() + "/ended"
	e := newTestExecutor()
	done := make(chan *ScriptResult, 1)
	go func() {
		r, _ := e.Execute(ScriptExecution{ID: "held", ScriptType: ScriptTypeBash, Timeout: 60,
			Script: fmt.Sprintf("sleep 8 &\nprintf x > %q\nexit 0\n", ended)})
		done <- r
	}()
	waitForNonEmptyFile(t, ended)
	r := waitForRunning(t, e, "held")
	awaitReaped(t, r.command().Process.Pid)
	outcome, err := e.Cancel("held", "cc", 0)
	if err != nil {
		t.Fatal(err)
	}
	if res := <-done; outcome != CancelNotFound || res.Cancelled || res.Error == "execution cancelled" {
		t.Fatalf("the cancel answers %q, the result is %+v", outcome, res)
	}
}
