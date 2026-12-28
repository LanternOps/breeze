package sessionbroker

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #12624: a helper that is stuck in a driver call can be terminated and still
// not go away. Its replacement must start by itself once Windows has ended it,
// and never beside it.

// newLingeringHarness is newRecycleHarness with a process whose Terminate
// succeeds and which stays alive until the test calls h.proc.markExited.
func newLingeringHarness(t *testing.T) *recycleHarness {
	t.Helper()
	h := newRecycleHarness(t)
	h.m.gracePeriod = 20 * time.Millisecond
	h.m.finalWait = 20 * time.Millisecond
	h.proc.mu.Lock()
	h.proc.terminateExits = false
	h.proc.mu.Unlock()
	return h
}

func (h *recycleHarness) entryState() helperState {
	h.m.registry.mu.Lock()
	defer h.m.registry.mu.Unlock()
	if e := h.m.registry.current[h.key]; e != nil {
		return e.state
	}
	return ""
}

// waitSpawns waits until n helpers were spawned and tracked. The run loop is
// not running in these tests: whatever is spawned was spawned without it.
func (h *recycleHarness) waitSpawns(t *testing.T, n int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		pid := h.m.registry.processID(h.key)
		if h.spawner.SpawnCount(h.key) == n && pid != 0 && pid != h.proc.pid {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("spawn count = %d with pid %d tracked, want %d and a new pid", h.spawner.SpawnCount(h.key), pid, n)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func (h *recycleHarness) wantNoSecondHelper(t *testing.T, when string) {
	t.Helper()
	if n := h.spawner.SpawnCount(h.key); n != 1 {
		t.Fatalf("%s: spawn count = %d, want 1: a second helper beside a process that still exists", when, n)
	}
}

// recyclePending runs a recycle that must end with the old process still there.
func (h *recycleHarness) recyclePending(t *testing.T) {
	t.Helper()
	if err := h.m.RecycleHelper(h.session, "stuck", ready); !errors.Is(err, ErrHelperRecyclePending) {
		t.Errorf("err = %v, want ErrHelperRecyclePending", err)
	}
}

const (
	logReplaced   = "replaced helper that can no longer use DXGI capture"
	logStillThere = "has not exited yet"
)

func TestRecycleHelperStartsTheReplacementOnceALingeringProcessIsGone(t *testing.T) {
	h := newLingeringHarness(t)
	logs := captureLogs(t)
	h.recyclePending(t)
	h.wantNoSecondHelper(t, "after the kill")
	if out := logs.String(); strings.Contains(out, logReplaced) || !strings.Contains(out, logStillThere) {
		t.Errorf("the log must say that the old process is still there, and claim no replacement:\n%s", out)
	}

	h.proc.markExited(1)
	h.waitSpawns(t, 2)
	waitForLogText(t, logs.String, logReplaced)
	h.m.reconcile()
	if n := h.spawner.SpawnCount(h.key); n != 2 {
		t.Errorf("spawn count = %d after a reconcile, want one replacement (2)", n)
	}
	if n := strings.Count(logs.String(), logReplaced); n != 1 {
		t.Errorf("%d replacement messages, want 1", n)
	}
}

// A process that was ended on purpose is not a helper that is slow to start.
func TestRecycleHelperLingeringPastTheStartupTimeout(t *testing.T) {
	h := newLingeringHarness(t)
	h.recyclePending(t)
	h.m.registry.mu.Lock()
	h.m.registry.current[h.key].launchedAt = time.Now().Add(-2 * helperStartupTimeout)
	h.m.registry.mu.Unlock()
	if h.m.registry.startupExpired(h.key, time.Now(), helperStartupTimeout) {
		t.Error("a terminated helper is treated as one that never started")
	}
	_, before, _ := h.proc.counts()
	h.m.reconcile()
	h.wantNoSecondHelper(t, "past the startup timeout")
	if _, after, _ := h.proc.counts(); after != before {
		t.Errorf("the run loop terminated the process %d more times", after-before)
	}

	h.proc.markExited(1)
	h.waitSpawns(t, 2)
}

func TestRecycleHelperProcessThatNeverGoes(t *testing.T) {
	h := newLingeringHarness(t)
	logs := captureLogs(t)
	h.recyclePending(t)
	for range 5 {
		h.m.reconcile()
		h.m.spawnKey(h.key)
	}
	h.wantNoSecondHelper(t, "for ever")
	if s := h.entryState(); s != helperTerminated {
		t.Errorf("state = %q, want %q", s, helperTerminated)
	}
	out := logs.String()
	if strings.Contains(out, logReplaced) {
		t.Errorf("a replacement was logged that never happened:\n%s", out)
	}
	if n := strings.Count(out, logStillThere); n != 1 {
		t.Errorf("%d messages about the process that is still there, want 1:\n%s", n, out)
	}
	// A desktop start that waits for this helper hears what it waits for.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if res := h.m.WaitForHelperReady(ctx, h.key); res.Status != HelperWaitPreviousExiting {
		t.Errorf("wait status = %q, want %q", res.Status, HelperWaitPreviousExiting)
	}
}

func TestStopWhileARecycledProcessLingers(t *testing.T) {
	h := newLingeringHarness(t)
	logs := captureLogs(t)
	h.recyclePending(t)
	// Only the lingering process is left for the stop to wait for.
	h.m.stopKey(HelperKey{WindowsSessionID: 7, Role: ipc.HelperRoleUser})
	h.m.gracePeriod, h.m.finalWait = 10*time.Second, 10*time.Second
	stopped := make(chan struct{})
	go func() { h.m.Stop(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("the service stop waits for a process that was already terminated")
	}
	h.proc.markExited(1)
	waitForState(t, h, helperExited)
	time.Sleep(30 * time.Millisecond)
	h.wantNoSecondHelper(t, "after the service stopped")
	if strings.Contains(logs.String(), logReplaced) {
		t.Error("a replacement was logged after the service stopped")
	}
}

// The service stops while RecycleHelper still waits for the process.
func TestStopWhileARecycleWaits(t *testing.T) {
	h := newLingeringHarness(t)
	h.m.stopKey(HelperKey{WindowsSessionID: 7, Role: ipc.HelperRoleUser})
	h.m.gracePeriod, h.m.finalWait = 5*time.Second, 5*time.Second
	result := make(chan error, 1)
	go func() { result <- h.m.RecycleHelper(h.session, "stuck", ready) }()
	waitForState(t, h, helperTerminated)
	h.m.Stop()
	h.proc.markExited(1)
	select {
	case <-result:
	case <-time.After(3 * time.Second):
		t.Fatal("RecycleHelper did not return")
	}
	h.wantNoSecondHelper(t, "after the service stopped")
}

func TestSecondRecycleRequestWhileTheProcessLingers(t *testing.T) {
	h := newLingeringHarness(t)
	h.recyclePending(t)
	for range helperRecycleLimit + 1 {
		if err := h.m.RecycleHelper(h.session, "stuck", ready); !errors.Is(err, ErrHelperRecycleStale) {
			t.Fatalf("second request: err = %v, want ErrHelperRecycleStale", err)
		}
	}
	h.wantNoSecondHelper(t, "after more requests")
	h.proc.markExited(1)
	h.waitSpawns(t, 2)
	h.m.mu.Lock()
	used := len(h.m.recycles[h.key])
	h.m.mu.Unlock()
	if used != 1 {
		t.Errorf("one replacement used %d of the budget, want 1", used)
	}
}

// Windows refuses to terminate a process that is already ending (access
// denied). That is not a failed kill: the first one took.
func TestSecondTerminateOfAnEndingProcessIsNotAFailure(t *testing.T) {
	h := newLingeringHarness(t)
	h.proc.mu.Lock()
	h.proc.terminateErr = errors.New("access denied")
	h.proc.mu.Unlock()
	h.recyclePending(t)
	h.proc.markExited(1)
	h.waitSpawns(t, 2)
}

// The broker's kill failed and retained the key, the tracked handle's took.
// Once the process is known to be gone the retention has nothing to protect,
// and its own probe cannot tell: the PID no longer opens.
func TestReplacementIsNotHeldByRetentionOfAGoneProcess(t *testing.T) {
	h := newLingeringHarness(t)
	h.peer.terminateErr = errors.New("access denied")
	h.b.mu.Lock()
	h.b.helperKeyPIDAliveFn = func(uint32) (bool, bool) { return false, false }
	h.b.mu.Unlock()
	h.recyclePending(t)
	h.proc.markExited(1)
	h.waitSpawns(t, 2)
}

func TestLingeringProcessOfASessionNobodyNeeds(t *testing.T) {
	h := newLingeringHarness(t)
	logs := captureLogs(t)
	h.recyclePending(t)
	h.m.removeDesired(h.key)
	h.m.stopKey(h.key)
	if s := h.entryState(); s != helperTerminated {
		t.Fatalf("state = %q after a stop, want %q: the process still exists", s, helperTerminated)
	}
	h.proc.markExited(1)
	waitForState(t, h, helperExited)
	time.Sleep(30 * time.Millisecond)
	h.wantNoSecondHelper(t, "with no lease")
	if strings.Contains(logs.String(), logReplaced) {
		t.Error("a replacement was logged that nobody asked for")
	}
}

// A lease released and taken again while the process lingers.
func TestLingeringProcessOfASessionNeededAgain(t *testing.T) {
	h := newLingeringHarness(t)
	h.recyclePending(t)
	h.m.removeDesired(h.key)
	h.m.stopKey(h.key)
	h.m.reconcile() // the detector still lists the session: desired again
	h.wantNoSecondHelper(t, "needed again")
	h.proc.markExited(1)
	h.waitSpawns(t, 2)
}

// A replacement that could not be spawned is not a success.
func TestFailedSpawnIsNotLoggedAsAReplacement(t *testing.T) {
	h := newRecycleHarness(t)
	logs := captureLogs(t)
	h.m.spawner = failingSpawner{}
	if err := h.m.RecycleHelper(h.session, "leaked", ready); err == nil {
		t.Error("a replacement that did not start was reported as one")
	}
	if out := logs.String(); strings.Contains(out, logReplaced) {
		t.Errorf("logged a replacement that did not start:\n%s", out)
	}
}

type failingSpawner struct{}

func (failingSpawner) Spawn(HelperKey) (helperProcess, error) { return nil, errors.New("no token") }
func (failingSpawner) Close() error                           { return nil }

// newUntrackedHarness connects a helper this manager did not spawn (a
// scheduled task). proc is what a handle opened on its PID shows.
func newUntrackedHarness(t *testing.T) *recycleHarness {
	t.Helper()
	h := &recycleHarness{key: HelperKey{WindowsSessionID: 7, Role: ipc.HelperRoleSystem}}
	h.proc = newFakeHelperProcess(4100)
	h.proc.terminateExits = false
	h.spawner = &fakeHelperSpawner{}
	h.b = New("recycle-"+t.Name(), nil)
	h.m = newHelperLifecycleManager(h.b, fakeLifecycleDetector{sessions: []DetectedSession{{Session: "7", State: "active", Type: "rdp"}}}, nil, h.spawner)
	h.m.gracePeriod, h.m.finalWait = 20*time.Millisecond, 20*time.Millisecond
	h.m.openHelper = func(uint32) (helperProcess, error) { return h.proc, nil }
	t.Cleanup(func() {
		h.proc.markExited(1)
		h.m.Stop()
		h.b.Close()
	})
	h.peer = newFakeOwnedPeerProcess(4100)
	h.session = newOwnedSession(t, h.b, h.key, terminatingPeer{h.peer, h.proc})
	h.m.sessionAuthenticated(h.session)
	h.m.reconcile()
	if n := h.spawner.SpawnCount(h.key); n != 0 {
		t.Fatalf("spawned %d helpers beside a connected one", n)
	}
	return h
}

func TestRecycleHelperItDidNotSpawnWaitsForTheProcessToo(t *testing.T) {
	h := newUntrackedHarness(t)
	h.recyclePending(t)
	h.m.reconcile()
	if n := h.spawner.SpawnCount(h.key); n != 0 {
		t.Fatalf("spawned %d helpers beside a process that still exists", n)
	}
	h.proc.markExited(1)
	h.waitSpawns(t, 1)
}

// Without a handle nobody can tell when the old process is gone, so it is left
// alone: it still serves GDI video.
func TestRecycleHelperThatCannotBeOpenedIsLeftAlone(t *testing.T) {
	h := newUntrackedHarness(t)
	h.m.openHelper = func(uint32) (helperProcess, error) { return nil, errors.New("access denied") }
	if err := h.m.RecycleHelper(h.session, "stuck", ready); !errors.Is(err, ErrHelperRecycleUnavailable) {
		t.Fatalf("err = %v, want ErrHelperRecycleUnavailable", err)
	}
	if n, _ := h.peer.counts(); n != 0 {
		t.Error("the helper was terminated")
	}
	if h.b.HelperSessionByKey(h.key) != h.session {
		t.Error("the helper lost its session")
	}
	if h.session.BeingReplaced() {
		t.Error("the helper that was left alone gets no more work")
	}
}

func waitForState(t *testing.T, h *recycleHarness, want helperState) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for h.entryState() != want {
		if time.Now().After(deadline) {
			t.Fatalf("state = %q, want %q", h.entryState(), want)
		}
		time.Sleep(time.Millisecond)
	}
}

func waitForLogText(t *testing.T, logs func() string, want string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(logs(), want) {
		if time.Now().After(deadline) {
			t.Fatalf("never logged %q:\n%s", want, logs())
		}
		time.Sleep(time.Millisecond)
	}
}

// A failed wait says nothing about the process, so it must not start a second
// helper beside it.
func TestRecycleHelperWaitFailsWhileTheProcessLingers(t *testing.T) {
	h := newLingeringHarness(t)
	h.recyclePending(t)
	h.proc.waitFails <- errors.New("wait failed")
	time.Sleep(50 * time.Millisecond)
	h.m.reconcile()
	h.wantNoSecondHelper(t, "after a failed wait")
	h.proc.markExited(1)
	h.waitSpawns(t, 2)
}

// The wait for a running helper failed long before it is replaced. Its entry
// reads as exited then, which proves nothing: the process is opened again.
func TestRecycleHelperWhoseWaitHadFailed(t *testing.T) {
	h := newLingeringHarness(t)
	h.proc.waitFails <- errors.New("wait failed")
	waitForState(t, h, helperExited)
	h.proc.mu.Lock()
	h.proc.alive = false // what a closed handle reads as
	h.proc.mu.Unlock()
	reopened := newFakeHelperProcess(h.proc.pid)
	reopened.terminateExits = false
	t.Cleanup(func() { reopened.markExited(1) })
	h.m.openHelper = func(uint32) (helperProcess, error) { return reopened, nil }

	h.recyclePending(t)
	h.m.reconcile()
	h.wantNoSecondHelper(t, "while the process still exists")
	reopened.markExited(1)
	h.waitSpawns(t, 2)
}

// A claimed entry's exit must be proven from before the kill on.
func TestFailedWaitOfAClaimedHelperIsNotItsExit(t *testing.T) {
	r := newHelperRegistry()
	key := HelperKey{WindowsSessionID: 7, Role: ipc.HelperRoleSystem}
	r.attach(key, newFakeHelperProcess(4100), "", "")
	entry := r.claimForRecycle(key, 4100)
	if entry == nil {
		t.Fatal("the running helper could not be claimed")
	}
	if !r.noteWaitFailed(entry) || waitDone(entry.done, 0) {
		t.Error("a failed wait was recorded as the exit of a claimed helper")
	}
}

// The retry must come after the backoff the failed spawn has set: before it,
// the run loop would refuse and leave the key to the 30s tick.
func TestReplacementThatDidNotStartIsRetriedAfterTheBackoff(t *testing.T) {
	h := newRecycleHarness(t)
	h.m.spawner = failingSpawner{}
	if err := h.m.RecycleHelper(h.session, "stuck", ready); !errors.Is(err, ErrHelperRecycleNotStarted) {
		t.Fatalf("err = %v, want ErrHelperRecycleNotStarted", err)
	}
	h.m.spawner = h.spawner
	for len(h.m.kickCh) > 0 {
		<-h.m.kickCh
		t.Error("the run loop was woken inside the backoff")
	}
	select {
	case <-h.m.kickCh:
	case <-time.After(5 * time.Second):
		t.Fatal("the run loop was not woken")
	}
	h.m.reconcile()
	h.waitSpawns(t, 2)
}

// The run loop may see the exit first and start the new helper itself.
func TestReplacementTheRunLoopIsStartingIsNoFailure(t *testing.T) {
	h := newLingeringHarness(t)
	h.recyclePending(t)
	h.m.registry.mu.Lock()
	entry := h.m.registry.current[h.key]
	h.m.registry.newEntryLocked(h.key, entry) // reserved, not attached yet
	h.m.registry.mu.Unlock()
	logs := captureLogs(t)
	h.proc.markExited(1)
	waitForLogText(t, logs.String, "already starting a new one")
	if err := h.m.startReplacement(entry); err != nil {
		t.Errorf("err = %v, want none", err)
	}
}
