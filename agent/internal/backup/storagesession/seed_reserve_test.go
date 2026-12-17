package storagesession

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestSeedReserveRenew(t *testing.T) {
	p, b := budgetWriter(t, 4, 100)
	if err := p.EnableSeedBudget(.1); err != nil {
		t.Fatal(err)
	}
	if _, err := p.CheckDigests(t.Context(), []string{objKey("a")}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := p.boundPut(t.Context(), bytes.NewReader([]byte("x")), objKey("b"), 1, "A", false); !errors.Is(err, ErrSeedCallsLimit) || len(b.callsFor("objects:resolve")) != 0 {
		t.Fatalf("resolve: %v", err)
	}
	if err := p.ensureLeaseAt(t.Context(), true); err != nil {
		t.Fatalf("renew at low water: %v", err)
	}
	if calls, _ := p.SeedBudgetRemaining(); calls != 0 {
		t.Fatalf("remaining calls %d", calls)
	}
	if err := p.ensureLeaseAt(t.Context(), true); !errors.Is(err, ErrSeedCallsLimit) || len(b.callsFor(renewOp)) != 2 {
		t.Fatalf("hard limit: %v", err)
	}
}

func TestSeedInvalidLimits(t *testing.T) {
	for _, limits := range []string{`{"maxCalls":0,"maxResolvedObjects":10}`, `{"maxCalls":10,"maxResolvedObjects":0}`, `{"maxCalls":"bad"}`, `{}`, `null`} {
		t.Run(limits, func(t *testing.T) {
			p, _ := budgetWriter(t, 10, 10)
			p.desc.Limits = []byte(limits)
			err := p.EnableSeedBudget(.1)
			if err == nil || !strings.Contains(err.Error(), "invalid seed session limits") {
				t.Fatalf("limits %s: %v", limits, err)
			}
		})
	}
}

func TestSeedReserveCleanup(t *testing.T) {
	p, b := budgetWriter(t, 11, 10)
	if err := p.EnableSeedBudget(.1); err != nil {
		t.Fatal(err)
	}
	// Server usage already includes all objects and the last file-work call.
	p.budget.observeUsage([]byte(`{"calls":9,"resolvedObjects":10}`))
	if err := p.ensureLeaseAt(t.Context(), true); err != nil || len(b.callsFor(renewOp)) != 1 {
		t.Fatalf("renew: %v", err)
	}
	if err := p.chargeSeedRequest("multipart:abort", nil); err != nil {
		t.Fatalf("abort at low water: %v", err)
	}
	if err := p.chargeSeedRequest("multipart:abort", nil); !errors.Is(err, ErrSeedCallsLimit) {
		t.Fatalf("abort past hard ceiling: %v", err)
	}
}
