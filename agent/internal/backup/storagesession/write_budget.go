package storagesession

import (
	"encoding/json"
	"errors"
	"math"
	"sync"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const (
	maxWriteCalls   = 200_000
	maxWriteObjects = 2_000_000
)

// A low-water stop is local. The session is still usable for publishing.
var (
	ErrSeedCallsLimit   = providers.ErrSeedCallsLimit
	ErrSeedObjectsLimit = providers.ErrSeedObjectsLimit
)

func seedLimit(err error) bool {
	return errors.Is(err, ErrSeedCallsLimit) || errors.Is(err, ErrSeedObjectsLimit)
}

type resolveBody struct {
	Requests []writeRequest `json:"requests"`
}
type headBody struct {
	Keys          []string `json:"keys"`
	seedLookahead bool
	capture       map[string]recoveryHead
	probe         bool
}

type seedCharge struct{ calls, objects int64 }

type seedBudget struct {
	autoSlice                          bool
	observed                           seedCharge
	mu                                 sync.Mutex
	enabled, publishing, separateHeads bool
	calls, objects                     int64
	maxCalls, maxObjects               int64
	reserveCalls, reserveObjects       int64
}

// EnableSeedBudget applies the seed command's low-water mark before probing
// storage. Never spend more than the API's write session ceilings, even if
// the optional envelope limits are absent or higher.
func (p *WriteProvider) EnableSeedBudget(lowWaterFraction float64) error {
	return p.enableSeedBudget(lowWaterFraction, false)
}

// EnableAutoSliceBudget keeps ordinary lookahead. Some files in a plan
// may already have paid for their URLs when the last grant was issued.
func (p *WriteProvider) EnableAutoSliceBudget(lowWaterFraction float64) error {
	return p.enableSeedBudget(lowWaterFraction, true)
}

func (p *WriteProvider) enableSeedBudget(lowWaterFraction float64, auto bool) error {
	limits := struct {
		Calls   int64 `json:"maxCalls"`
		Objects int64 `json:"maxResolvedObjects"`
	}{}
	if p.desc.Limits == nil {
		limits.Calls, limits.Objects = maxWriteCalls, maxWriteObjects
	} else if json.Unmarshal(p.desc.Limits, &limits) != nil || limits.Calls <= 0 || limits.Objects <= 0 {
		return errors.New("storage session: invalid seed session limits: maxCalls and maxResolvedObjects must both be positive integers")
	}
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	b.maxCalls = min(maxWriteCalls, limits.Calls)
	b.maxObjects = min(maxWriteObjects, limits.Objects)
	b.reserveCalls = int64(math.Ceil(float64(b.maxCalls) * lowWaterFraction))
	b.reserveObjects = int64(math.Ceil(float64(b.maxObjects) * lowWaterFraction))
	b.enabled, b.publishing, b.autoSlice = true, false, auto
	return nil
}

// DisableSeedBudget restores ordinary behavior after a declined seed.
func (p *WriteProvider) DisableSeedBudget() {
	p.budget.mu.Lock()
	defer p.budget.mu.Unlock()
	p.budget.enabled = false
}

// BeginSeedPublish releases the reserve once file workers have drained.
// The absolute ceiling continues to apply, including to retries and renews.
func (p *WriteProvider) BeginSeedPublish() {
	p.budget.mu.Lock()
	defer p.budget.mu.Unlock()
	p.budget.publishing = true
}

// SeedBudgetRemaining reports the session allowance including the reserve.
func (p *WriteProvider) SeedBudgetRemaining() (calls, objects int64) {
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	return max(0, b.maxCalls-b.calls), max(0, b.maxObjects-b.objects)
}

// Charge before sending so concurrent lookahead, HEAD, multipart and renew
// requests cannot spend the same allowance twice. Count all requested keys,
// including possible denials. Retain the charge on ambiguous failures.
func (c *sessionControl) chargeSeedRequest(op string, body any) error {
	return c.reserveSeedRequest(op, body, &seedCharge{})
}

func (c *sessionControl) reserveSeedRequest(op string, body any, charge *seedCharge) error {
	b := &c.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.enabled && c.desc.Limits == nil {
		return nil
	}
	var objects int64
	var seedLookahead bool
	switch v := body.(type) {
	case resolveBody:
		objects = int64(len(v.Requests))
	case headBody:
		if !b.separateHeads {
			objects = int64(len(v.Keys))
		}
		seedLookahead = v.seedLookahead
	}
	if b.enabled {
		// Keep the lease alive and clean up unfinished multipart uploads
		// even while draining. Publish releases both reserves separately.
		reserve, reserveObjects := b.reserveCalls, b.reserveObjects
		// A late resume HEAD (including a retry) still pays the original
		// low-water limits. Publish may need its own HEAD to verify a PUT.
		if b.publishing && !seedLookahead {
			reserve, reserveObjects = 0, 0
		}
		if op == renewOp || op == "multipart:abort" {
			reserve = 0
		}
		if b.calls >= b.maxCalls-reserve {
			return ErrSeedCallsLimit
		}
		if objects > 0 && objects > b.maxObjects-reserveObjects-b.objects {
			return ErrSeedObjectsLimit
		}
	}
	// A session with advertised limits may have renewed or bound its
	// reservation before the command enabled enforcement.
	*charge = seedCharge{calls: 1, objects: objects}
	b.calls++
	b.objects += objects
	return nil
}

// A renewal may have reported a higher usage while the HEAD was in flight.
func (b *seedBudget) refundHead(charge seedCharge) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.calls = max(b.observed.calls, b.calls-charge.calls)
	b.objects = max(b.observed.objects, b.objects-charge.objects)
}

func (b *seedBudget) observeUsage(raw json.RawMessage) {
	var usage struct {
		Calls   int64 `json:"calls"`
		Objects int64 `json:"resolvedObjects"`
	}
	if json.Unmarshal(raw, &usage) != nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.observed.calls = max(b.observed.calls, usage.Calls)
	b.observed.objects = max(b.observed.objects, usage.Objects)
	b.calls = max(b.calls, usage.Calls)
	b.objects = max(b.objects, usage.Objects)
}

// SeedAdmissionError checks both low-water marks before the file pass
// opens a file. The per-request charge remains authoritative if another
// goroutine spends the remaining allowance after this check.
func (p *WriteProvider) SeedAdmissionError() error {
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.enabled {
		return nil
	}
	if b.calls >= b.maxCalls-b.reserveCalls {
		return ErrSeedCallsLimit
	}
	if b.objects >= b.maxObjects-b.reserveObjects {
		return ErrSeedObjectsLimit
	}
	return nil
}

// SeedPlanLimit bounds a new lookahead grant to one resolve. The caller
// drains the previous grant first. Charges include outstanding requests,
// even before their responses arrive, and retries still pay individually.
func (p *WriteProvider) SeedPlanLimit() int {
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.enabled {
		return p.desc.MaxBatch
	}
	if b.calls >= b.maxCalls-b.reserveCalls {
		return 0
	}
	return min(p.desc.MaxBatch, int(max(0, b.maxObjects-b.reserveObjects-b.objects)))
}

// SeparateHeadBudget reports whether HEAD can run without spending resolved
// objects. A seed needs a broker response advertising separate accounting.
func (p *WriteProvider) SeparateHeadBudget() bool {
	p.budget.mu.Lock()
	defer p.budget.mu.Unlock()
	return p.budget.separateHeads || (!p.budget.enabled && p.desc.Limits == nil)
}

// Leave the requested key in the batch even at zero. The request charge
// checks the current allowance again under lock before sending anything.
func (p *WriteProvider) resolveLimit() int {
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.enabled || !b.autoSlice || b.publishing {
		return p.desc.MaxBatch
	}
	return min(p.desc.MaxBatch, int(max(1, b.maxObjects-b.reserveObjects-b.objects)))
}
