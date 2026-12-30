package watchdog

import (
	"context"
	"testing"
	"time"
)

// dozingClock jumps far ahead on the first Sleep, as a Modern Standby laptop
// does, then advances normally.
type dozingClock struct {
	now    time.Time
	dozed  bool
	length time.Duration
}

func (c *dozingClock) Now() time.Time { return c.now }

func (c *dozingClock) Sleep(_ context.Context, d time.Duration) error {
	if !c.dozed {
		c.dozed = true
		d = c.length
	}
	c.now = c.now.Add(d)
	return nil
}

func TestWaitForState_DozeIsNotATimeout(t *testing.T) {
	stopping := serviceSnapshot{State: serviceStopPending, PID: 1}
	backend := newFakeWindowsBackend(stopping, stopping, serviceSnapshot{State: serviceStopped})
	c := newWindowsRecoveryController(backend, &dozingClock{now: time.Unix(0, 0), length: 28 * time.Minute})

	got, err := c.waitForState(RecoveryRequest{Context: context.Background()}, serviceStopped, windowsStopTimeout)
	if err != nil || got.State != serviceStopped {
		t.Fatalf("doze counted against the stop timeout: state=%s err=%v", got.State, err)
	}
}

func TestWaitForSettled_DozeIsNotATimeout(t *testing.T) {
	stopping := serviceSnapshot{State: serviceStopPending, PID: 1}
	backend := newFakeWindowsBackend(stopping, stopping, serviceSnapshot{State: serviceStopped})
	c := newWindowsRecoveryController(backend, &dozingClock{now: time.Unix(0, 0), length: 28 * time.Minute})

	got, err := c.waitForSettled(RecoveryRequest{Context: context.Background()}, windowsObserveTimeout)
	if err != nil || got.State != serviceStopped {
		t.Fatalf("doze counted against the settle timeout: state=%s err=%v", got.State, err)
	}
}

func TestDozeDeadline_RestartsAreLimited(t *testing.T) {
	now := time.Unix(0, 0)
	d := newDozeDeadline(now, windowsStopTimeout)
	for i := 0; i < windowsMaxDozeRestarts; i++ {
		now = now.Add(time.Hour)
		if !d.poll(now) || d.expired(now) {
			t.Fatalf("doze %d counted against the timeout", i+1)
		}
	}
	now = now.Add(time.Hour)
	if d.poll(now) || !d.expired(now) {
		t.Fatal("the timeout kept starting over past the limit")
	}
}

func TestObserveTransition_DozeIsNotATimeout(t *testing.T) {
	stopping := serviceSnapshot{State: serviceStopPending, PID: 1}
	backend := newFakeWindowsBackend(stopping, serviceSnapshot{State: serviceStopped})
	c := newWindowsRecoveryController(backend, &dozingClock{now: time.Unix(0, 0), length: 28 * time.Minute})

	got, err := c.observeTransition(RecoveryResult{}, RecoveryRequest{Context: context.Background()}, stopping)
	if err != nil || got.FinalState != string(serviceStopped) {
		t.Fatalf("doze counted against the observe timeout: state=%s err=%v", got.FinalState, err)
	}
}
