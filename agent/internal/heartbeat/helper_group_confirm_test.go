package heartbeat

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// fakeConfirmClock stands in for time.AfterFunc: it records each timer and
// lets the test fire it.
type fakeConfirmClock struct {
	mu     sync.Mutex
	timers []*fakeConfirmTimer
}

type fakeConfirmTimer struct {
	d       time.Duration
	f       func()
	stopped bool
}

func (t *fakeConfirmTimer) Stop() bool {
	was := !t.stopped
	t.stopped = true
	return was
}

func (c *fakeConfirmClock) after(d time.Duration, f func()) stoppableTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeConfirmTimer{d: d, f: f}
	c.timers = append(c.timers, t)
	return t
}

func (c *fakeConfirmClock) armed() []*fakeConfirmTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []*fakeConfirmTimer
	for _, t := range c.timers {
		if !t.stopped {
			out = append(out, t)
		}
	}
	return out
}

// On macOS a removal needs a second, confirming answer at least
// IPCGroupRemovalConfirmInterval after the first. The reconcile otherwise
// runs only on session events and helper starts, so the daemon arms one
// timer for that interval while a removal waits, and the timer runs the
// reconcile again. A reconcile with nothing waiting stops it.
func TestDarwinIPCGroupReconcileSchedulesTheConfirmingAnswer(t *testing.T) {
	clock := &fakeConfirmClock{}
	timer := &ipcGroupConfirmTimer{after: clock.after}
	results := []sessionbroker.IPCGroupReconcileResult{
		{AwaitingRemoval: []string{"dave"}},
		{AwaitingRemoval: []string{"dave"}},
		{Removed: []string{"dave"}},
	}
	calls := 0
	reconcile := func() (sessionbroker.IPCGroupReconcileResult, error) {
		res := results[calls]
		calls++
		return res, nil
	}
	f := &fakeLaunchd{codes: map[string][]int{}}

	runDarwinIPCGroupReconcile(reconcile, &ipcGroupNotices{}, f.reviver(), timer)
	armed := clock.armed()
	if len(armed) != 1 || armed[0].d != sessionbroker.IPCGroupRemovalConfirmInterval {
		t.Fatalf("armed timers = %+v, want one for %v", armed, sessionbroker.IPCGroupRemovalConfirmInterval)
	}

	// A session event reconciles before the timer fires: still one timer.
	runDarwinIPCGroupReconcile(reconcile, &ipcGroupNotices{}, f.reviver(), timer)
	armed = clock.armed()
	if len(armed) != 1 {
		t.Fatalf("armed timers = %d after a second reconcile, want 1", len(armed))
	}

	// The timer runs the reconcile again; with nothing left waiting, no
	// timer stays armed.
	armed[0].f()
	if calls != 3 {
		t.Fatalf("reconciles = %d, want the timer to have run a third", calls)
	}
	if n := len(clock.armed()); n != 0 {
		t.Fatalf("armed timers = %d with nothing waiting, want 0", n)
	}
}

// A pass that fails, is incomplete or carries warnings settles nothing, and
// on an idle Mac no session event is sure to follow, so the daemon retries:
// first after the confirm interval, doubling with each further unclean pass
// up to linuxIPCGroupRecheckInterval. A clean pass with nothing waiting stops
// the retries and resets the back-off.
func TestDarwinIPCGroupReconcileRetriesAnUncleanPass(t *testing.T) {
	clock := &fakeConfirmClock{}
	timer := &ipcGroupConfirmTimer{after: clock.after}
	f := &fakeLaunchd{codes: map[string][]int{}}
	type step struct {
		res sessionbroker.IPCGroupReconcileResult
		err error
	}
	steps := []step{
		{err: errScutilForTest},
		{res: sessionbroker.IPCGroupReconcileResult{Incomplete: true}},
		{res: sessionbroker.IPCGroupReconcileResult{Warnings: []error{errors.New("remove dave: dscl failed")}}},
		{err: errScutilForTest},
		{err: errScutilForTest},
		{res: sessionbroker.IPCGroupReconcileResult{}},
		{err: errScutilForTest},
	}
	calls := 0
	reconcile := func() (sessionbroker.IPCGroupReconcileResult, error) {
		s := steps[calls]
		calls++
		return s.res, s.err
	}
	base := sessionbroker.IPCGroupRemovalConfirmInterval
	want := []time.Duration{base, 2 * base, 4 * base, 8 * base, 16 * base, 0, base}
	for i, w := range want {
		if got := runDarwinIPCGroupReconcile(reconcile, &ipcGroupNotices{}, f.reviver(), timer); steps[i].err != nil && got != nil {
			t.Fatalf("pass %d: restarted = %v after a failed reconcile, want nil", i, got)
		}
		armed := clock.armed()
		if w == 0 {
			if len(armed) != 0 {
				t.Fatalf("pass %d: armed timers = %+v after a clean pass, want none", i, armed)
			}
			continue
		}
		w = min(w, linuxIPCGroupRecheckInterval)
		if len(armed) != 1 || armed[0].d != w {
			t.Fatalf("pass %d: armed timers = %+v, want one for %v", i, armed, w)
		}
	}
}

// Two reconciles can overlap: the reconcile itself is serialized, but
// applying a result (which may restart helpers) is not. A result that was
// read earlier must not cancel the confirming timer armed for a result read
// after it.
func TestDarwinIPCGroupReconcileAnEarlierResultDoesNotCancelALaterTimer(t *testing.T) {
	clock := &fakeConfirmClock{}
	timer := &ipcGroupConfirmTimer{after: clock.after}

	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	slow := launchAgentReviver{
		launchctl: func(args ...string) (int, string) {
			once.Do(func() {
				close(entered)
				<-release
			})
			return 0, ""
		},
		sleep: func(time.Duration) {},
	}
	first := func() (sessionbroker.IPCGroupReconcileResult, error) {
		return sessionbroker.IPCGroupReconcileResult{Added: []string{"alice"}, AddedUIDs: []int{501}}, nil
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		runDarwinIPCGroupReconcile(first, &ipcGroupNotices{}, slow, timer)
	}()
	<-entered

	second := func() (sessionbroker.IPCGroupReconcileResult, error) {
		return sessionbroker.IPCGroupReconcileResult{AwaitingRemoval: []string{"dave"}}, nil
	}
	f := &fakeLaunchd{codes: map[string][]int{}}
	runDarwinIPCGroupReconcile(second, &ipcGroupNotices{}, f.reviver(), timer)
	if n := len(clock.armed()); n != 1 {
		t.Fatalf("armed timers = %d after the later reconcile, want 1", n)
	}

	close(release)
	<-done
	armed := clock.armed()
	if len(armed) != 1 || armed[0].d != sessionbroker.IPCGroupRemovalConfirmInterval {
		t.Fatalf("armed timers = %+v once the earlier result was applied, want the later reconcile's confirming timer", armed)
	}
}

var errScutilForTest = errors.New("scutil: failed")
