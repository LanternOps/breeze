package userhelper

import (
	"errors"
	"log/slog"
	"testing"
	"time"
)

// fastPolicy is testPolicy with a fast first reconnect. With the harness
// jitter pinned to the top of its range, a fast wait is exactly
// 2*FastReconnect and a normal wait is 1.5*backoff.
func fastPolicy() ReconnectPolicy {
	p := testPolicy()
	p.FastReconnect = 100 * time.Millisecond
	return p
}

func assertWaits(t *testing.T, got, want []time.Duration) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("expected %d sleeps, got %d: %v", len(want), len(got), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("wait[%d] = %v, want %v (all: %v)", i, got[i], want[i], got)
		}
	}
}

// #12792: a helper whose healthy connection drops must come back fast, or a
// desktop start retried within the next half minute finds no helper.
func TestSupervisorFastFirstReconnectAfterAuthenticatedDrop(t *testing.T) {
	transient := errors.New("recv: ipc: read header: aborted")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()

	script := []*fakeSupervisedClient{
		// Long-lived, authenticated connection drops: fast reconnect.
		newFakeClient(transient, fixedNow.Add(-10*time.Minute)),
		// It reconnects but drops again after 5s: the existing policy,
		// starting from the floor because the fast wait did not advance it.
		newFakeClient(transient, fixedNow.Add(-5*time.Second)),
		// Never authenticates: the backoff keeps doubling as before.
		newFakeClient(transient, time.Time{}),
	}
	h, done := newHarness(t, fastPolicy(), script)
	h.now = fixedNow

	if res := h.sup.Run(done); res.Reason != StopShutdown {
		t.Fatalf("expected StopShutdown, got %v (err=%v)", res.Reason, res.Err)
	}
	assertWaits(t, h.waits, []time.Duration{
		200 * time.Millisecond,  // fast first reconnect
		1500 * time.Millisecond, // backoff 1s (floor)
		3 * time.Second,         // backoff 2s
	})
}

// A connection that never authenticated proves nothing about the broker
// taking this helper back, and is the shape of the #387 storm (binary path
// verification, rate limiting, missing SID). It keeps the full backoff.
func TestSupervisorNoFastReconnectWithoutAuthentication(t *testing.T) {
	transient := errors.New("dial pipe: file not found")
	script := []*fakeSupervisedClient{
		newFakeClient(transient, time.Time{}),
		newFakeClient(transient, time.Time{}),
	}
	h, done := newHarness(t, fastPolicy(), script)

	h.sup.Run(done)
	assertWaits(t, h.waits, []time.Duration{
		1500 * time.Millisecond,
		3 * time.Second,
	})
}

// Storm bound: a helper that authenticates and is dropped again and again
// gets ONE fast reconnect, then the existing exponential backoff. The fast
// reconnect is re-armed only by a connection that stayed up past
// StableThreshold, so it can fire at most once per stable period.
func TestSupervisorFastReconnectFiresOncePerStableConnection(t *testing.T) {
	transient := errors.New("recv: EOF")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()
	short := fixedNow.Add(-5 * time.Second)

	script := []*fakeSupervisedClient{
		newFakeClient(transient, short),
		newFakeClient(transient, short),
		newFakeClient(transient, short),
		newFakeClient(transient, short),
		newFakeClient(transient, short),
		// Stable again: backoff resets AND the fast reconnect re-arms.
		newFakeClient(transient, fixedNow.Add(-90*time.Second)),
		newFakeClient(transient, short),
	}
	h, done := newHarness(t, fastPolicy(), script)
	h.now = fixedNow

	h.sup.Run(done)
	assertWaits(t, h.waits, []time.Duration{
		200 * time.Millisecond, // armed at start
		1500 * time.Millisecond,
		3 * time.Second,
		6 * time.Second,
		12 * time.Second,       // 8s cap (MaxBackoff) plus 1.5x jitter
		200 * time.Millisecond, // stable connection re-armed it
		1500 * time.Millisecond,
	})
}

// A fast wait is FastReconnect plus up to FastReconnect of jitter, so the
// helpers of a multi-session host that drop together do not reconnect in
// the same instant.
func TestSupervisorFastReconnectJitterRange(t *testing.T) {
	transient := errors.New("recv: EOF")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()

	for _, tc := range []struct {
		name   string
		jitter func(int64) int64
		want   time.Duration
	}{
		{"bottom", func(int64) int64 { return 0 }, 100 * time.Millisecond},
		{"top", func(n int64) int64 { return n - 1 }, 200 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, done := newHarness(t, fastPolicy(), []*fakeSupervisedClient{
				newFakeClient(transient, fixedNow.Add(-10*time.Minute)),
			})
			h.now = fixedNow
			h.sup.jitter = tc.jitter
			h.sup.Run(done)
			assertWaits(t, h.waits, []time.Duration{tc.want})
		})
	}
}

// Zero keeps today's behaviour (the macOS desktop helper's policy), and a
// fast reconnect that is not faster than the floor is meaningless, so
// normalize turns it off rather than let it exceed MinBackoff.
func TestReconnectPolicyNormalizeFastReconnect(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   time.Duration
		want time.Duration
	}{
		{"unset stays off", 0, 0},
		{"negative is off", -time.Second, 0},
		{"below floor kept", 2 * time.Second, 2 * time.Second},
		{"at floor is off", 30 * time.Second, 0},
		{"above floor is off", time.Minute, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ReconnectPolicy{MinBackoff: 30 * time.Second, FastReconnect: tc.in}.normalize()
			if got.FastReconnect != tc.want {
				t.Errorf("FastReconnect = %v, want %v", got.FastReconnect, tc.want)
			}
		})
	}
}

func TestSupervisorFastReconnectOffKeepsFullBackoff(t *testing.T) {
	transient := errors.New("recv: EOF")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()
	h, done := newHarness(t, testPolicy(), []*fakeSupervisedClient{
		newFakeClient(transient, fixedNow.Add(-10*time.Minute)),
	})
	h.now = fixedNow
	h.sup.Run(done)
	assertWaits(t, h.waits, []time.Duration{1500 * time.Millisecond})
}

// The Windows/Linux user-helper policy keeps the conservative #387 floor and
// adds the fast first reconnect, which must fit well inside the 10s the
// always-on desktop start waits for a helper (findOrSpawnHelper).
func TestUserHelperReconnectPolicy(t *testing.T) {
	p := UserHelperReconnectPolicy()
	if p.MinBackoff != 30*time.Second || p.MaxBackoff != 5*time.Minute || p.StableThreshold != 60*time.Second {
		t.Fatalf("user-helper backoff changed: %+v", p)
	}
	if p.WarnLimit != 3 || p.WarnWindow != 5*time.Minute {
		t.Fatalf("user-helper warn limiter changed: %+v", p)
	}
	if p.FastReconnect != time.Second {
		t.Fatalf("FastReconnect = %v, want 1s", p.FastReconnect)
	}
	if n := p.normalize(); n.FastReconnect != p.FastReconnect {
		t.Fatalf("normalize disabled the user-helper fast reconnect: %+v", n)
	}
	// Worst case: FastReconnect plus full jitter.
	if worst := 2 * p.FastReconnect; worst > 5*time.Second {
		t.Fatalf("fast reconnect worst case %v leaves too little of the 10s start wait", worst)
	}
}

// A fast wait is as interruptible as the backoff: shutdown during it ends the
// loop without another attempt.
func TestSupervisorShutdownDuringFastReconnect(t *testing.T) {
	transient := errors.New("recv: EOF")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()
	done := make(chan struct{})
	var clients int
	var waits []time.Duration
	sup := &Supervisor{
		Name:   "test helper",
		Policy: fastPolicy(),
		NewClient: func() SupervisedClient {
			clients++
			return newFakeClient(transient, fixedNow.Add(-10*time.Minute))
		},
		now:    func() time.Time { return fixedNow },
		jitter: func(int64) int64 { return 0 },
		sleep: func(d time.Duration, _ <-chan struct{}) bool {
			waits = append(waits, d)
			close(done)
			return false
		},
	}

	res := sup.Run(done)
	if res.Reason != StopShutdown || !errors.Is(res.Err, transient) {
		t.Fatalf("expected StopShutdown carrying the drop error, got %v (err=%v)", res.Reason, res.Err)
	}
	if clients != 1 {
		t.Errorf("expected exactly 1 attempt, got %d", clients)
	}
	assertWaits(t, waits, []time.Duration{100 * time.Millisecond})
}

// The fast reconnect is logged even after the warn limiter has used up its
// budget on the same message, since it is what explains a quick reconnect.
func TestSupervisorLogsFastReconnectWhileWarningsSuppressed(t *testing.T) {
	transient := errors.New("recv: EOF")
	fixedNow := time.Unix(1_700_000_000, 0).UTC()
	script := []*fakeSupervisedClient{
		newFakeClient(transient, time.Time{}),
		newFakeClient(transient, time.Time{}),
		newFakeClient(transient, time.Time{}),
		newFakeClient(transient, time.Time{}), // over WarnLimit (3): suppressed
		newFakeClient(transient, fixedNow.Add(-5*time.Second)),
	}
	h, done := newHarness(t, fastPolicy(), script)
	h.now = fixedNow
	handler := &capturingHandler{}
	h.sup.Log = slog.New(handler)

	h.sup.Run(done)
	if got := h.waits[len(h.waits)-1]; got != 200*time.Millisecond {
		t.Fatalf("last wait = %v, want the fast reconnect (all: %v)", got, h.waits)
	}
	if got := handler.countAtLevel(slog.LevelWarn, "helper disconnected, reconnecting"); got != 4 {
		t.Fatalf("expected 3 budgeted warnings plus the fast reconnect, got %d", got)
	}
}
