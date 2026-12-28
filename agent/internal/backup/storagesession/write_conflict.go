package storagesession

import (
	"context"
	"time"
)

type conflictProof struct {
	size         int64
	tier, digest string
}

// Concurrent create-only PUTs can find earlier uploads together. Gather
// their HEAD checks briefly, retaining each file's own proof and deadline.
// The batch is detached under p.mu before any network work starts.
type conflictBatch struct {
	proofs   map[string]conflictProof
	done     chan struct{}
	waiters  int
	cancel   context.CancelFunc
	matches  map[string]bool
	readBack map[string]recoveryHead
	err      error
}

func (p *WriteProvider) checkConflict(ctx context.Context, key string, proof conflictProof) (map[string]bool, error) {
	p.mu.Lock()
	batch := p.batch.conflicts
	if batch == nil || len(batch.proofs) >= p.desc.MaxBatch || batch.proofs[key].tier != "" {
		shared, cancel := context.WithCancel(context.WithoutCancel(ctx))
		batch = &conflictBatch{proofs: make(map[string]conflictProof), done: make(chan struct{}), cancel: cancel}
		p.batch.conflicts = batch
		time.AfterFunc(5*time.Millisecond, func() {
			p.mu.Lock()
			if p.batch.conflicts == batch {
				p.batch.conflicts = nil
			}
			p.mu.Unlock()
			defer close(batch.done)
			defer cancel()
			if shared.Err() != nil {
				return
			}
			keys := make([]string, 0, len(batch.proofs))
			for k := range batch.proofs {
				keys = append(keys, k)
			}
			batch.readBack = make(map[string]recoveryHead)
			batch.matches, batch.err = p.checkHeads(shared, keys, func(k string) (int64, string, string) {
				d := batch.proofs[k]
				return d.size, d.tier, d.digest
			}, false, true, batch.readBack)
		})
	}
	batch.proofs[key] = proof
	batch.waiters++
	p.mu.Unlock()
	select {
	case <-ctx.Done():
		p.mu.Lock()
		batch.waiters--
		if batch.waiters == 0 {
			if p.batch.conflicts == batch {
				p.batch.conflicts = nil
			}
			batch.cancel()
		}
		p.mu.Unlock()
		return nil, ctx.Err()
	case <-batch.done:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if _, ok := batch.readBack[key]; ok && batch.err == nil {
			return nil, errNeedsReadBack
		}
		return batch.matches, batch.err
	}
}
