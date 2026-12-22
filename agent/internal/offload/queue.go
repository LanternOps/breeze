// Package offload runs work that may block, a slow disk above all, away from
// goroutines that must not.
package offload

import (
	"sync"

	"github.com/breeze-rmm/agent/internal/observability"
)

// Queue runs jobs one at a time, in the order they were added. Its goroutine
// exists only while there are jobs, so a Queue needs no stop: one that waits for
// a disk that never answers costs one goroutine. The zero value is ready.
type Queue struct {
	mu      sync.Mutex
	jobs    []*job // the first one is running
	running bool
}

type job struct {
	run func()
	// done closes when the job has finished, if somebody asked (Flushed).
	done chan struct{}
}

// Add queues run. It never blocks.
func (q *Queue) Add(run func()) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.jobs = append(q.jobs, &job{run: run})
	if !q.running {
		q.running = true
		go q.work()
	}
}

// Len returns the number of jobs not finished yet.
func (q *Queue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.jobs)
}

// Flushed returns a channel that closes when every job added before the call
// has finished. Asking adds nothing to the queue.
func (q *Queue) Flushed() <-chan struct{} {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.jobs) == 0 {
		done := make(chan struct{})
		close(done)
		return done
	}
	last := q.jobs[len(q.jobs)-1]
	if last.done == nil {
		last.done = make(chan struct{})
	}
	return last.done
}

func (q *Queue) work() {
	for {
		q.mu.Lock()
		if len(q.jobs) == 0 {
			q.jobs, q.running = nil, false
			q.mu.Unlock()
			return
		}
		next := q.jobs[0]
		q.mu.Unlock()

		next.do()

		q.mu.Lock()
		q.jobs[0] = nil // release what the job holds
		q.jobs = q.jobs[1:]
		if next.done != nil {
			close(next.done)
		}
		q.mu.Unlock()
	}
}

func (j *job) do() {
	defer observability.Recoverer("offload.Queue")
	j.run()
}
