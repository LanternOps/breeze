package backup

import (
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// TestResumeCheckSpeed prints how fast a later job checks what an earlier one
// uploaded, against a store that takes 15 ms per request. Set
// BREEZE_RESUME_CHECK_FILES to run it, and BREEZE_RESUME_CHECK_PROOF for a
// journal whose uploads the store confirmed.
func TestResumeCheckSpeed(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("BREEZE_RESUME_CHECK_FILES"))
	if n <= 0 {
		t.Skip("set BREEZE_RESUME_CHECK_FILES to measure")
	}
	delay, _ := time.ParseDuration(os.Getenv("BREEZE_RESUME_CHECK_DELAY"))
	if delay == 0 {
		delay = 15 * time.Millisecond
	}
	var line func(int, SnapshotFile, []byte) any
	if os.Getenv("BREEZE_RESUME_CHECK_PROOF") != "" {
		line = ordinaryLine
	}
	f := newCheckFixture(t, n, 4<<10, line)
	f.store.delay = delay
	p := f.store.writer(t, f.id, 600)
	stop, peak := make(chan struct{}), make(chan uint64)
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	go func() {
		var most uint64
		for {
			select {
			case <-stop:
				peak <- most
				return
			case <-time.After(50 * time.Millisecond):
				var m runtime.MemStats
				runtime.ReadMemStats(&m)
				most = max(most, m.HeapInuse)
			}
		}
	}()
	started := time.Now()
	reused, err := f.check(t.Context(), t, p, f.journal, true)
	elapsed := time.Since(started)
	close(stop)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, r := range reused {
		if r {
			count++
		}
	}
	t.Logf("%d files, %d reused in %s: %.0f per second; GET %d, resolve calls %d (%d objects, %d refused), HEAD calls %d (%d keys), peak concurrent GET %d, heap %d -> %d MiB",
		n, count, elapsed.Round(time.Millisecond), float64(n)/elapsed.Seconds(), f.store.gets, f.store.resolves, f.store.resolvedObjects, f.store.throttled,
		f.store.headCalls, f.store.heads, f.store.peak, before.HeapInuse>>20, <-peak>>20)
}
