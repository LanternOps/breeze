package storagesession

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// A Retry-After of a full backoff step makes every wait exactly this long,
// whatever the jitter.
const throttleTestWait = throttleMaxBackoff

func TestThrottleBudgetCountsWallClockNotConcurrentCallers(t *testing.T) {
	const callers = 8 // the upload pool's workers
	clock := &fakeClock{now: time.Now()}
	c := &sessionControl{now: clock.Now}
	rounds := 0
	for ; rounds < 30; rounds++ {
		var wg sync.WaitGroup
		errs := make(chan error, callers)
		for range callers {
			wg.Go(func() {
				if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
					errs <- err
				}
			})
		}
		wg.Wait()
		close(errs)
		if err := <-errs; err != nil {
			if !errors.Is(err, ErrSessionUnavailable) || !strings.Contains(err.Error(), "kept rate limiting this session") {
				t.Fatalf("unexpected error: %v", err)
			}
			break
		}
		clock.Advance(throttleTestWait)
	}
	if got := time.Duration(rounds) * throttleTestWait; got != throttleSessionBudget {
		t.Fatalf("session ended after %s of wall-clock throttling by %d callers, want %s", got, callers, throttleSessionBudget)
	}
}

func TestThrottleBudgetChargesTheUnionOfWaits(t *testing.T) {
	clock := &fakeClock{now: time.Now()}
	c := &sessionControl{now: clock.Now}
	waits := []struct {
		at, retryAfter time.Duration
	}{
		{0, throttleTestWait},
		{30 * time.Second, throttleTestWait},
		{40 * time.Second, 0}, // a backoff of at most 1.5s, inside [30,90]
		{80 * time.Second, throttleTestWait},
		{200 * time.Second, throttleTestWait},
	}
	start := clock.Now()
	for _, w := range waits {
		clock.Advance(start.Add(w.at).Sub(clock.Now()))
		if _, err := c.throttleWait(w.retryAfter, 0); err != nil {
			t.Fatal(err)
		}
	}
	// [0,60], [30,90], [40,41.5] and [80,140] overlap into 140s; [200,260]
	// adds 60s. The short wait must not pull the end back from 90s.
	if want := 200 * time.Second; c.throttleStretch != want {
		t.Fatalf("charged %s, want %s", c.throttleStretch, want)
	}
}

// throttleFor charges one caller's consecutive throttled waits totalling d
// (whole throttleTestWait steps), moving the clock past each.
func throttleFor(t *testing.T, c *sessionControl, clock *fakeClock, d time.Duration) error {
	t.Helper()
	for waited := time.Duration(0); waited < d; waited += throttleTestWait {
		if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
			return err
		}
		clock.Advance(throttleTestWait)
	}
	return nil
}

func TestThrottleBudgetIsGivenBackWhenACallIsAdmitted(t *testing.T) {
	// Three days of a long backup: every hour a five-minute throttled
	// episode that clears. Six hours of throttling in all, never one
	// unbroken stretch near the budget.
	clock := &fakeClock{now: time.Now()}
	c := &sessionControl{now: clock.Now}
	const episode = 5 * time.Minute
	for hour := range 72 {
		if err := throttleFor(t, c, clock, episode); err != nil {
			t.Fatalf("hour %d: brief throttling that cleared ended the session: %v", hour, err)
		}
		c.controlCallAdmitted()
		clock.Advance(time.Hour - episode)
	}
}

func TestThrottleBudgetEndsOneSustainedStretch(t *testing.T) {
	clock := &fakeClock{now: time.Now()}
	c := &sessionControl{now: clock.Now}
	// Earlier stretches that cleared change nothing: the budget is for one
	// unbroken stretch, and a sustained one still ends the session.
	for range 3 {
		if err := throttleFor(t, c, clock, 10*time.Minute); err != nil {
			t.Fatal(err)
		}
		c.controlCallAdmitted()
	}
	err := throttleFor(t, c, clock, throttleSessionBudget)
	if err != nil {
		t.Fatalf("ended before a full budget of unbroken throttling: %v", err)
	}
	_, err = c.throttleWait(throttleTestWait, 0)
	if !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("a stretch past the budget did not end the session: %v", err)
	}
	for _, want := range []string{"kept rate limiting this session", "15m0s", "no call admitted"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q does not say %q", err, want)
		}
	}
	// Ended means ended: an admitted call afterwards does not revive it.
	c.controlCallAdmitted()
	if lost := c.sessionLost(); !errors.Is(lost, ErrSessionUnavailable) {
		t.Fatalf("session revived after it ended: %v", lost)
	}
}

func TestThrottleBudgetStretchesSeparatedByAnAdmittedCall(t *testing.T) {
	for _, admitted := range []bool{true, false} {
		clock := &fakeClock{now: time.Now()}
		c := &sessionControl{now: clock.Now}
		stretch := throttleSessionBudget - 2*throttleTestWait
		if err := throttleFor(t, c, clock, stretch); err != nil {
			t.Fatal(err)
		}
		if admitted {
			c.controlCallAdmitted()
		}
		err := throttleFor(t, c, clock, stretch)
		if admitted && err != nil {
			t.Fatalf("two stretches under the budget, an admitted call between, ended the session: %v", err)
		}
		if !admitted && !errors.Is(err, ErrSessionUnavailable) {
			t.Fatalf("one stretch of %s without an admitted call did not end the session: %v", 2*stretch, err)
		}
	}
}

func TestThrottleBudgetDoesNotChargeAWaitFromBeforeTheAdmissionAgain(t *testing.T) {
	clock := &fakeClock{now: time.Now()}
	c := &sessionControl{now: clock.Now}
	// One worker waits [0,60]; another's call is admitted at 10s; a third
	// is refused at 10s and waits [10,70]. Only [60,70] is new throttled
	// time: [10,60] was already charged, to the stretch that just ended.
	if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
		t.Fatal(err)
	}
	clock.Advance(10 * time.Second)
	c.controlCallAdmitted()
	if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
		t.Fatal(err)
	}
	if want := 10 * time.Second; c.throttleStretch != want {
		t.Fatalf("new stretch charged %s, want %s", c.throttleStretch, want)
	}
}

func TestControlCallAdmissionRule(t *testing.T) {
	for status, want := range map[int]bool{
		http.StatusOK:                  true,
		http.StatusNoContent:           true,
		http.StatusConflict:            true, // previous_writer_active: past the limiter
		http.StatusNotFound:            true,
		http.StatusUnauthorized:        true, // fails the call, but not for rate
		http.StatusForbidden:           true,
		http.StatusTooManyRequests:     false,
		http.StatusInternalServerError: false,
		http.StatusBadGateway:          false,
		http.StatusServiceUnavailable:  false,
		http.StatusGatewayTimeout:      false,
	} {
		if got := admittedStatus(status); got != want {
			t.Errorf("admittedStatus(%d) = %v, want %v", status, got, want)
		}
	}
}

// throttledEpisodes answers objects:resolve with 429 (Retry-After 60) the
// first `refusals` times after each reset, then lets calls through; reset
// starts the next episode.
func throttledEpisodes(refusals int) (hook func(op string, _ map[string]any, w http.ResponseWriter) bool, reset func()) {
	var mu sync.Mutex
	n := 0
	return func(op string, _ map[string]any, w http.ResponseWriter) bool {
			if op != "objects:resolve" {
				return false
			}
			mu.Lock()
			defer mu.Unlock()
			if n >= refusals {
				return false
			}
			n++
			w.Header().Set("Retry-After", "60")
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
			return true
		}, func() {
			mu.Lock()
			n = 0
			mu.Unlock()
		}
}

func movingClock(t *testing.T) *fakeClock {
	t.Helper()
	clock := &fakeClock{now: time.Now()}
	orig := retrySleep
	retrySleep = func(ctx context.Context, d time.Duration) error { clock.Advance(d); return ctx.Err() }
	t.Cleanup(func() { retrySleep = orig })
	return clock
}

func TestWriteProviderAdmittedCallGivesTheThrottleBudgetBack(t *testing.T) {
	clock := movingClock(t)
	b := newFakeWriteBackend(t)
	hook, reset := throttledEpisodes(4) // four minutes refused, then admitted
	b.set(func(b *fakeWriteBackend) { b.controlHook = hook; b.nowFn = clock.Now })
	p := newTestWriteProvider(t, b, Options{Now: clock.Now})
	src := writeTempData(t, []byte("x"))
	// Six episodes: 24 minutes throttled in all, none longer than four.
	for i := range 6 {
		reset()
		if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err != nil {
			t.Fatalf("upload %d: throttling that cleared ended the session: %v", i, err)
		}
	}
}

func TestWriteProviderServerErrorsAndRenewsDoNotGiveTheThrottleBudgetBack(t *testing.T) {
	clock := movingClock(t)
	b := newFakeWriteBackend(t)
	// A control plane that never admits a work call, alternating 429 and
	// 503, while it keeps answering renews.
	var mu sync.Mutex
	n := 0
	b.set(func(b *fakeWriteBackend) {
		b.nowFn = clock.Now
		b.controlHook = func(op string, _ map[string]any, w http.ResponseWriter) bool {
			if op != "objects:resolve" {
				return false
			}
			mu.Lock()
			n++
			odd := n%2 == 1
			mu.Unlock()
			if odd {
				w.Header().Set("Retry-After", "60")
				writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
			} else {
				writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable"})
			}
			return true
		}
	})
	p := newTestWriteProvider(t, b, Options{Now: clock.Now})
	src := writeTempData(t, []byte("x"))
	var err error
	for i := 0; i < 30 && !errors.Is(err, ErrSessionUnavailable); i++ {
		_, err = p.UploadWithDigest(context.Background(), src, objKey("files/a"))
	}
	if !errors.Is(err, ErrSessionUnavailable) || !strings.Contains(err.Error(), "kept rate limiting this session") {
		t.Fatalf("429s interleaved with 5xx (and admitted renews) never ended the session: %v", err)
	}
	// The stretch outlived the lease, so renews were admitted inside it and
	// did not give the budget back either.
	if len(b.callsFor("renew")) == 0 {
		t.Fatal("no renew inside the throttled stretch; the test does not cover that renews do not end it")
	}
}
