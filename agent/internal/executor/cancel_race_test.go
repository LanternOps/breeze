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

// The marker on the result closes the execution as cancelled on the server, so it
// has to agree with the answer to the cancel (gradeCancelOutcome).
func TestOnlyAStopIsMarkedOnTheResult(t *testing.T) {
	for _, tc := range []struct {
		name               string
		requested, started bool
		kill               killState
		want               bool
	}{
		{"no cancel, killed at its timeout", false, true, killedByTimeout, false},
		{"cancelled before it started", true, false, notKilled, true},
		{"killed by the cancel", true, true, killedByCancel, true},
		{"ended by itself as the cancel came", true, true, notKilled, false},
		{"killed at its timeout as the cancel came", true, true, killedByTimeout, false},
	} {
		r := newRunningExecution(time.Now(), ScriptTypeBash)
		if tc.requested {
			r.markCancelRequested("cc", 0)
		}
		if tc.started {
			r.markStarted()
		}
		r.attachProcessGroup(4242)
		r.noteKill(tc.kill, nil)
		stopped, by := r.stopped()
		if stopped != tc.want || (by == "cc") != tc.want {
			t.Errorf("%s: stopped %v by %q, want %v", tc.name, stopped, by, tc.want)
		}
		if outcome := gradeCancelOutcome(r.killOutcome()); tc.requested && (outcome == CancelTerminated) != stopped {
			t.Errorf("%s: the result says stopped=%v, the cancel %q", tc.name, stopped, outcome)
		}
	}
}
