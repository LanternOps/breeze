package storagesession

import (
	"encoding/json"
	"errors"
	"math"
	"sync"
)

const (
	maxWriteCalls   = 200_000
	maxWriteObjects = 2_000_000
)

// A low-water stop is local. The session is still usable for publishing.
var (
	ErrSeedCallsLimit   = errors.New("storage session: seed calls limit reached")
	ErrSeedObjectsLimit = errors.New("storage session: seed objects limit reached")
)

func seedLimit(err error) bool {
	return errors.Is(err, ErrSeedCallsLimit) || errors.Is(err, ErrSeedObjectsLimit)
}

type resolveBody struct {
	Requests []writeRequest `json:"requests"`
}
type headBody struct {
	Keys []string `json:"keys"`
}

type seedBudget struct {
	mu                           sync.Mutex
	enabled                      bool
	calls, objects               int64
	maxCalls, maxObjects         int64
	reserveCalls, reserveObjects int64
}

// EnableSeedBudget applies the seed command's low-water mark before probing
// storage. Never spend more than the API's write session ceilings, even if
// the optional envelope limits are absent or higher.
func (p *WriteProvider) EnableSeedBudget(lowWaterFraction float64) {
	limits := struct {
		Calls   int64 `json:"maxCalls"`
		Objects int64 `json:"maxResolvedObjects"`
	}{maxWriteCalls, maxWriteObjects}
	if isPresent(p.desc.Limits) && json.Unmarshal(p.desc.Limits, &limits) != nil {
		// Malformed advertised limits cannot safely grant any work.
		limits.Calls, limits.Objects = 0, 0
	}
	b := &p.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	b.maxCalls = min(maxWriteCalls, max(0, limits.Calls))
	b.maxObjects = min(maxWriteObjects, max(0, limits.Objects))
	b.reserveCalls = int64(math.Ceil(float64(b.maxCalls) * lowWaterFraction))
	b.reserveObjects = int64(math.Ceil(float64(b.maxObjects) * lowWaterFraction))
	b.enabled = true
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
	p.budget.reserveCalls, p.budget.reserveObjects = 0, 0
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
func (c *sessionControl) chargeSeedRequest(body any) error {
	b := &c.budget
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.enabled && c.desc.Limits == nil {
		return nil
	}
	var objects int64
	switch v := body.(type) {
	case resolveBody:
		objects = int64(len(v.Requests))
	case headBody:
		objects = int64(len(v.Keys))
	}
	if b.enabled {
		if b.calls >= b.maxCalls-b.reserveCalls {
			return ErrSeedCallsLimit
		}
		if objects > b.maxObjects-b.reserveObjects-b.objects {
			return ErrSeedObjectsLimit
		}
	}
	// A session with advertised limits may have renewed or bound its
	// reservation before the command enabled enforcement.
	b.calls++
	b.objects += objects
	return nil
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
	b.calls = max(b.calls, usage.Calls)
	b.objects = max(b.objects, usage.Objects)
}
