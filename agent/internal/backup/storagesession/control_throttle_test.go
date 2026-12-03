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
	for _, step := range []time.Duration{0, 30 * time.Second, 170 * time.Second} {
		clock.Advance(step)
		if _, err := c.throttleWait(throttleTestWait, 0); err != nil {
			t.Fatal(err)
		}
	}
	// [0,60] and [30,90] overlap into 90s; [200,260] adds 60s.
	if want := 150 * time.Second; c.throttleWaited != want {
		t.Fatalf("charged %s, want %s", c.throttleWaited, want)
	}
}
