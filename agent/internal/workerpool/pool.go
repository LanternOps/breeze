package workerpool

import (
	"context"
	"runtime/debug"
	"sync"

	"github.com/breeze-rmm/agent/internal/logging"
)

var log = logging.L("workerpool")

// Task is a unit of work submitted to the pool.
type Task func()

// Pool is a bounded goroutine pool with a fixed-size task queue.
type Pool struct {
	maxWorkers int
	queue      chan Task
	wg         sync.WaitGroup
	stopOnce   sync.Once
	closeOnce  sync.Once
	stopChan   chan struct{}
	ctx        context.Context
	cancel     context.CancelFunc

	// mu makes "check accepting, count the task, queue it" one step against
	// "stop accepting". Once accepting is false under mu, no Submit can touch wg
	// or queue any more, so Drain may wait on wg and close queue. Never hold mu
	// while a task runs or while waiting: tasks may call the pool themselves.
	mu        sync.Mutex
	accepting bool
}

// New creates a pool with maxWorkers goroutines and a task queue of queueSize.
func New(maxWorkers, queueSize int) *Pool {
	if maxWorkers < 1 {
		maxWorkers = 1
	}
	if queueSize < 1 {
		queueSize = 1
	}

	ctx, cancel := context.WithCancel(context.Background())

	p := &Pool{
		maxWorkers: maxWorkers,
		queue:      make(chan Task, queueSize),
		stopChan:   make(chan struct{}),
		ctx:        ctx,
		cancel:     cancel,
		accepting:  true,
	}

	for i := 0; i < maxWorkers; i++ {
		go p.worker()
	}

	log.Info("worker pool started", "workers", maxWorkers, "queueSize", queueSize)
	return p
}

// Context returns the pool-wide context, cancelled after Drain returns
// (whether it completed normally or timed out). Tasks can capture this via
// closure to check for cancellation.
func (p *Pool) Context() context.Context {
	return p.ctx
}

// Stopping is closed when Drain starts, while tasks are still running. A long
// task selects on it so shutdown does not wait for it.
func (p *Pool) Stopping() <-chan struct{} {
	return p.stopChan
}

// Submit enqueues a task. Returns false if the pool is stopped or the queue is full.
// A task it accepts is one that Drain waits for; a task it refuses never runs.
func (p *Pool) Submit(task Task) bool {
	accepted, queueFull := p.enqueue(task)
	if queueFull {
		log.Warn("worker pool queue full, task rejected")
	}
	return accepted
}

// enqueue does the work of Submit under mu. The send never blocks, so mu is
// held only briefly.
func (p *Pool) enqueue(task Task) (accepted, queueFull bool) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if !p.accepting {
		return false, false
	}

	// Count the task before the send: a worker may finish it at once.
	p.wg.Add(1)
	select {
	case p.queue <- task:
		return true, false
	default:
		p.wg.Done() // undo the Add since task was not enqueued
		return false, true
	}
}

// StopAccepting prevents new tasks from being submitted. Once it returns, every
// Submit returns false.
func (p *Pool) StopAccepting() {
	p.stopAccepting()
}

// stopAccepting reports whether this call is the one that stopped the pool.
func (p *Pool) stopAccepting() bool {
	p.mu.Lock()
	defer p.mu.Unlock()

	wasAccepting := p.accepting
	p.accepting = false
	return wasAccepting
}

// Shutdown is the preferred shutdown method: calls StopAccepting then Drain.
func (p *Pool) Shutdown(ctx context.Context) {
	p.StopAccepting()
	p.Drain(ctx)
}

// Drain waits for all in-flight and queued tasks to complete, respecting the
// context deadline. Call StopAccepting first to prevent new submissions.
// If StopAccepting was not called, Drain calls it automatically as a safety guard.
// After Drain returns, the queue channel is closed so worker goroutines exit.
func (p *Pool) Drain(ctx context.Context) {
	// Safety guard: auto-stop accepting if caller forgot
	if p.stopAccepting() {
		log.Warn("Drain called without StopAccepting, auto-stopping")
	}

	p.stopOnce.Do(func() {
		close(p.stopChan)
	})

	done := make(chan struct{})
	go func() {
		p.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
		log.Info("worker pool drained")
	case <-ctx.Done():
		log.Warn("worker pool drain timed out")
	}

	// Cancel pool-wide context so in-flight tasks can observe cancellation
	p.cancel()

	// Close queue so worker goroutines exit and are not leaked. Safe also after a
	// timeout: Submit no longer sends, and workers still run what is queued.
	p.closeOnce.Do(func() {
		close(p.queue)
	})
}

func (p *Pool) worker() {
	for {
		select {
		case task, ok := <-p.queue:
			if !ok {
				return
			}
			p.runTask(task)
		case <-p.stopChan:
			// Drain remaining queued tasks until the channel is closed.
			// Reading until close (not using default) prevents a race where
			// this worker exits while tasks remain in the channel.
			for task := range p.queue {
				p.runTask(task)
			}
			return
		}
	}
}

// runTask executes a single task with panic recovery. wg.Done is called here
// to match the wg.Add in Submit.
func (p *Pool) runTask(task Task) {
	defer p.wg.Done()
	defer func() {
		if r := recover(); r != nil {
			log.Error("task panicked", "panic", r, "stack", string(debug.Stack()))
		}
	}()
	task()
}
