package offload

import (
	"slices"
	"testing"
	"time"
)

func wait(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out")
	}
}

func TestQueueRunsJobsInOrderWithoutBlockingTheCaller(t *testing.T) {
	var q Queue
	wait(t, q.Flushed()) // nothing to wait for

	hold := make(chan struct{})
	var got []int
	q.Add(func() { <-hold })
	for i := range 5 {
		q.Add(func() { got = append(got, i) })
	}
	if n := q.Len(); n != 6 {
		t.Fatalf("Len = %d, want 6 with the first job still running", n)
	}
	flushed := q.Flushed()
	if n := q.Len(); n != 6 {
		t.Fatalf("Len = %d after Flushed, want 6: asking is not a job", n)
	}
	select {
	case <-flushed:
		t.Fatal("Flushed closed before the jobs ran")
	default:
	}
	close(hold)
	wait(t, flushed)
	if want := []int{0, 1, 2, 3, 4}; !slices.Equal(got, want) {
		t.Fatalf("ran %v, want %v", got, want)
	}
}

func TestQueueSurvivesAPanicAndEndsItsGoroutine(t *testing.T) {
	var q Queue
	q.Add(func() { panic("job") })
	ran := make(chan struct{})
	q.Add(func() { close(ran) })
	wait(t, ran)

	idle := func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		return !q.running && len(q.jobs) == 0
	}
	for deadline := time.Now().Add(10 * time.Second); !idle(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the goroutine outlived its jobs")
		}
	}
	again := make(chan struct{})
	q.Add(func() { close(again) })
	wait(t, again)
}
