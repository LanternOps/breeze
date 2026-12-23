//go:build !windows

package executor

import (
	"fmt"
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
