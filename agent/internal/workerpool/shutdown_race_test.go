package workerpool

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// expiredContext returns a context that is already done, so a Drain that gets it
// runs out of time at once.
func expiredContext() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

// waitOrFail fails the test when done is not closed in time, which is how a
// deadlock in the pool shows up.
func waitOrFail(t *testing.T, done <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

// drainWithoutHurry drains the pool with no deadline of its own and fails the
// test if that never returns.
func drainWithoutHurry(t *testing.T, p *Pool) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.Drain(context.Background())
	}()
	waitOrFail(t, done, "an unhurried Drain")
}

// TestSubmitRacingShutdown submits from many goroutines while others stop and
// drain the pool. Submit must queue the task, and then an unhurried Drain waits
// for it, or return false, and then the task never runs.
func TestSubmitRacingShutdown(t *testing.T) {
	const (
		rounds     = 50
		submitters = 8
		perWorker  = 20
	)

	unhurried := func(p *Pool) { p.Drain(context.Background()) }
	hurried := func(p *Pool) { p.Drain(expiredContext()) }
	stop := func(p *Pool) { p.StopAccepting() }
	shutdown := func(p *Pool) { p.Shutdown(context.Background()) }

	cases := []struct {
		name     string
		stoppers []func(*Pool)
	}{
		{"stop then drain", []func(*Pool){func(p *Pool) { p.StopAccepting(); p.Drain(context.Background()) }}},
		{"drain alone", []func(*Pool){unhurried}},
		{"drain out of time", []func(*Pool){hurried}},
		{"shutdown twice at once", []func(*Pool){shutdown, shutdown}},
		{"everything at once", []func(*Pool){stop, stop, unhurried, hurried, shutdown}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for round := 0; round < rounds; round++ {
				p := New(2, 4)

				var ran, accepted [submitters * perWorker]atomic.Bool
				start := make(chan struct{})
				// Stoppers wait for the first accepted task, so that no round
				// passes because the pool stopped before anyone submitted.
				firstAccepted := make(chan struct{})
				var once sync.Once
				var submitting, stopping sync.WaitGroup

				for s := 0; s < submitters; s++ {
					submitting.Add(1)
					go func() {
						defer submitting.Done()
						<-start
						for i := 0; i < perWorker; i++ {
							id := s*perWorker + i
							if p.Submit(func() { ran[id].Store(true) }) {
								accepted[id].Store(true)
								once.Do(func() { close(firstAccepted) })
							}
						}
					}()
				}
				for _, stopper := range tc.stoppers {
					stopping.Add(1)
					go func() {
						defer stopping.Done()
						<-firstAccepted
						stopper(p)
					}()
				}

				close(start)
				done := make(chan struct{})
				go func() {
					defer close(done)
					submitting.Wait()
					stopping.Wait()
				}()
				waitOrFail(t, done, "submitters and stoppers")

				// Also covers a Drain after one that ran out of time: it still
				// waits for every accepted task.
				drainWithoutHurry(t, p)

				for id := range ran {
					if a, r := accepted[id].Load(), ran[id].Load(); a != r {
						t.Fatalf("round %d, task %d: accepted = %v, ran = %v", round, id, a, r)
					}
				}
			}
		})
	}
}

// TestUnhurriedDrainWaitsForRacingSubmit looks at the moment Drain returns: by
// then every accepted task has run, also one accepted while Drain was starting.
func TestUnhurriedDrainWaitsForRacingSubmit(t *testing.T) {
	const (
		rounds     = 100
		submitters = 8
		perWorker  = 20
	)
	for round := 0; round < rounds; round++ {
		p := New(2, 4)
		var ran atomic.Int32
		var accepted atomic.Int32
		start := make(chan struct{})
		firstAccepted := make(chan struct{})
		var once sync.Once
		var submitting sync.WaitGroup
		for s := 0; s < submitters; s++ {
			submitting.Add(1)
			go func() {
				defer submitting.Done()
				<-start
				for i := 0; i < perWorker; i++ {
					if p.Submit(func() { ran.Add(1) }) {
						accepted.Add(1)
						once.Do(func() { close(firstAccepted) })
					}
				}
			}()
		}

		close(start)
		waitOrFail(t, firstAccepted, "the first accepted task")
		p.Drain(context.Background())
		ranAtReturn := ran.Load()

		done := make(chan struct{})
		go func() { defer close(done); submitting.Wait() }()
		waitOrFail(t, done, "submitters")

		if got := accepted.Load(); got != ranAtReturn {
			t.Fatalf("round %d: %d tasks accepted, %d had run when Drain returned", round, got, ranAtReturn)
		}
	}
}

// TestTaskMayCallThePool runs each pool method from inside a task.
func TestTaskMayCallThePool(t *testing.T) {
	p := New(1, 4)
	done := make(chan struct{})
	var nestedRan atomic.Bool
	var acceptedBefore, acceptedAfter bool

	if !p.Submit(func() {
		defer close(done)
		acceptedBefore = p.Submit(func() { nestedRan.Store(true) })
		p.StopAccepting()
		// The task cannot outwait itself, so its Drain ends with its context.
		p.Drain(expiredContext())
		p.Shutdown(expiredContext())
		acceptedAfter = p.Submit(func() {})
	}) {
		t.Fatal("Submit on a new pool should return true")
	}
	waitOrFail(t, done, "a task that calls the pool")
	drainWithoutHurry(t, p)

	if !acceptedBefore || !nestedRan.Load() {
		t.Fatalf("nested task: accepted = %v, ran = %v, want both true", acceptedBefore, nestedRan.Load())
	}
	if acceptedAfter {
		t.Fatal("Submit after StopAccepting should return false")
	}
}

// TestTimedOutDrainStillRunsAcceptedTasks pins what happens after Drain runs
// out of time: new tasks are refused, those already queued still run, and the
// workers exit because the queue is closed.
func TestTimedOutDrainStillRunsAcceptedTasks(t *testing.T) {
	p := New(1, 4)
	started := make(chan struct{})
	blocker := make(chan struct{})
	queuedRan := make(chan struct{})

	if !p.Submit(func() { close(started); <-blocker }) {
		t.Fatal("first Submit should return true")
	}
	waitOrFail(t, started, "the blocking task")
	if !p.Submit(func() { close(queuedRan) }) {
		t.Fatal("second Submit should return true")
	}

	p.Drain(expiredContext())
	if p.Submit(func() {}) {
		t.Fatal("Submit after a timed-out Drain should return false")
	}
	select {
	case <-queuedRan:
		t.Fatal("the queued task ran while the only worker was blocked")
	default:
	}

	close(blocker)
	waitOrFail(t, queuedRan, "the queued task")
	// No second Drain here: the one that ran out of time must have closed the
	// queue, or the workers would never exit.
	select {
	case _, open := <-p.queue:
		if open {
			t.Fatal("the queue should be empty")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a Drain that ran out of time should close the queue")
	}
}
