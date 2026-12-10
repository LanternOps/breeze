package heartbeat

import (
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// The macOS daemon reconciles the breeze group on session events, helper
// starts and the post-update kickstart. A removal needs a second, confirming
// answer at least sessionbroker.IPCGroupRemovalConfirmInterval after the
// first, which none of those triggers is sure to bring, so while a removal
// waits the daemon arms one timer for that interval that runs the reconcile
// again. No darwin build tag, so the tests run on every runner.

// stoppableTimer is the part of *time.Timer the confirm timer uses.
type stoppableTimer interface{ Stop() bool }

// ipcGroupConfirmTimer holds at most one pending follow-up reconcile.
type ipcGroupConfirmTimer struct {
	// order serializes each reconcile with taking its sequence number, so a
	// higher number always means a later answer.
	order sync.Mutex
	mu    sync.Mutex
	t     stoppableTimer
	// issued is the sequence number of the latest reconcile started.
	issued uint64
	// uncleanPasses counts consecutive passes that settled nothing (failed,
	// incomplete or with warnings); it sets the retry back-off.
	uncleanPasses int
	// after starts a timer; time.AfterFunc when nil.
	after func(time.Duration, func()) stoppableTimer
}

// reconcile runs fn and returns its result with a sequence number that is
// higher than that of every reconcile run before it.
func (c *ipcGroupConfirmTimer) reconcile(fn func() (sessionbroker.IPCGroupReconcileResult, error)) (sessionbroker.IPCGroupReconcileResult, uint64, error) {
	c.order.Lock()
	defer c.order.Unlock()
	c.mu.Lock()
	c.issued++
	seq := c.issued
	c.mu.Unlock()
	res, err := fn()
	return res, seq, err
}

// schedule applies the follow-up decision of the reconcile numbered seq. A
// decision from a reconcile older than the latest one started is dropped:
// the later reconcile makes its own. Otherwise it stops any pending timer
// and, when delay is positive, arms one that calls run after delay. clean
// resets the retry back-off.
func (c *ipcGroupConfirmTimer) schedule(seq uint64, delay time.Duration, clean bool, run func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if seq < c.issued {
		return
	}
	if clean {
		c.uncleanPasses = 0
	}
	if c.t != nil {
		c.t.Stop()
		c.t = nil
	}
	if delay <= 0 {
		return
	}
	after := c.after
	if after == nil {
		after = func(d time.Duration, f func()) stoppableTimer { return time.AfterFunc(d, f) }
	}
	c.t = after(delay, run)
}

// retryDelay is the follow-up after a pass that settled nothing: the confirm
// interval, doubling with each further such pass up to
// linuxIPCGroupRecheckInterval (the Linux loop's retryAfterUncleanPass).
func (c *ipcGroupConfirmTimer) retryDelay() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := sessionbroker.IPCGroupRemovalConfirmInterval
	for range c.uncleanPasses {
		if d >= linuxIPCGroupRecheckInterval {
			break
		}
		d *= 2
	}
	c.uncleanPasses++
	return min(d, linuxIPCGroupRecheckInterval)
}

// runDarwinIPCGroupReconcile reconciles the breeze group, applies the result
// (applyIPCGroupReconcile) and schedules the follow-up: the confirming
// reconcile while a removal waits, and a backed-off retry after a pass that
// failed, was incomplete or carried warnings, since on an idle Mac no session
// event is sure to bring another pass.
func runDarwinIPCGroupReconcile(reconcile func() (sessionbroker.IPCGroupReconcileResult, error), notices *ipcGroupNotices, r launchAgentReviver, timer *ipcGroupConfirmTimer) map[string]bool {
	again := func() { runDarwinIPCGroupReconcile(reconcile, notices, r, timer) }
	res, seq, err := timer.reconcile(reconcile)
	if err != nil {
		timer.schedule(seq, timer.retryDelay(), false, again)
		log.Warn("could not read the graphical login sessions; breeze group membership left unchanged",
			"group", sessionbroker.IPCGroupName, "error", err.Error())
		return nil
	}
	restarted := applyIPCGroupReconcile(res, notices, r)
	switch {
	case len(res.AwaitingRemoval) > 0:
		timer.schedule(seq, sessionbroker.IPCGroupRemovalConfirmInterval, false, again)
	case res.Incomplete || len(res.Warnings) > 0:
		timer.schedule(seq, timer.retryDelay(), false, again)
	default:
		timer.schedule(seq, 0, true, nil)
	}
	return restarted
}
