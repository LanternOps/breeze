package storagesession

import (
	"context"
	"sync"
	"time"
)

// Reads through a write session (the check of an earlier job's objects) resolve
// one URL per object, and the session's object budget refills at 100 to 500 a
// second, depending on the server's load. The server does not say which, so the
// reads stay under the higher rate, and once it refused a resolve under the
// lower one, which it always grants, for a while.
const (
	readObjectsPerSecond     = 450
	readObjectsPerSecondSlow = 90
	readSlowFor              = 5 * time.Minute
)

type readRate struct {
	mu        sync.Mutex
	next      time.Time
	slowUntil time.Time
}

// paceReads reserves a send time for a resolve of n reads.
func (p *WriteProvider) paceReads(ctx context.Context, n int) error {
	r := &p.readRate
	r.mu.Lock()
	now := time.Now()
	rate := readObjectsPerSecond
	if now.Before(r.slowUntil) {
		rate = readObjectsPerSecondSlow
	}
	wait := r.next.Sub(now)
	if wait < 0 {
		r.next = now
	}
	r.next = r.next.Add(time.Second * time.Duration(n) / time.Duration(rate))
	r.mu.Unlock()
	if wait <= 0 {
		return ctx.Err()
	}
	return paceSleep(ctx, wait)
}

// readsRefused slows the reads down after a resolve the server refused for rate.
// The refused batch is sent again after wait, and spends what the budget earned
// until then: the next one keeps its distance from that.
func (p *WriteProvider) readsRefused(wait time.Duration) {
	r := &p.readRate
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	r.slowUntil = now.Add(readSlowFor)
	if next := now.Add(wait + time.Second*time.Duration(p.desc.MaxBatch)/readObjectsPerSecondSlow); r.next.Before(next) {
		r.next = next
	}
}
