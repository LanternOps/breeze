package storagesession

import (
	"errors"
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
		for i := 0; i < callers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
					errs <- err
				}
			}()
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
	if want := 200 * time.Second; c.throttleWaited != want {
		t.Fatalf("charged %s, want %s", c.throttleWaited, want)
	}
}
