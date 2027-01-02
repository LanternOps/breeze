package storagesession

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func budgetWriter(t *testing.T, calls, objects int) (*WriteProvider, *fakeWriteBackend) {
	t.Helper()
	_, b := digestStore(t, "valid")
	raw, err := json.Marshal(map[string]any{"storageSession": writeDescriptorJSON(t, func(d map[string]any) {
		d["limits"] = map[string]int{"maxCalls": calls, "maxResolvedObjects": objects}
		d["capabilities"] = append(d["capabilities"].([]string), "head", "digest_put")
	})})
	if err != nil {
		t.Fatal(err)
	}
	d, err := ParsePayload(raw, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	creds := Credentials{AgentID: testAgentID, AgentToken: testAgentToken, ControlPlaneOrigins: []string{d.BaseURL}}
	client := &http.Client{Transport: digestTransport{b}}
	p, err := NewWriteProvider(t.Context(), d, creds, Options{StorageClient: client, ControlClient: client, ControlCallsPerMinute: -1, RenewCheckInterval: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	hook := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		w.Header().Set("Date", time.Now().UTC().Format(http.TimeFormat))
		if op == renewOp {
			writeJSON(w, 200, map[string]any{"expiresIn": 600, "usage": map[string]int{"calls": 2, "resolvedObjects": 1}})
			return true
		}
		return hook(op, body, w)
	}
	return p, b
}

func TestOrdinaryWriteIgnoresSeedLimits(t *testing.T) {
	p, b := budgetWriter(t, 1, 1)
	for range 3 {
		if _, err := p.CheckDigests(t.Context(), []string{objKey("a"), objKey("b")}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(b.callsFor("objects:head")); n != 3 {
		t.Fatalf("ordinary HEAD calls = %d", n)
	}
}

func TestSeedBudget(t *testing.T) {
	for _, tc := range []struct {
		name           string
		calls, objects int
		want           error
	}{
		{"calls", 5, 100, ErrSeedCallsLimit}, {"objects", 100, 6, ErrSeedObjectsLimit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, b := budgetWriter(t, tc.calls, tc.objects)
			if err := p.EnableSeedBudget(.10); err != nil {
				t.Fatal(err)
			}
			// The renew answer accounts for two calls and one object.
			// Both cases leave exactly two two-key HEADs before low water.
			var wg sync.WaitGroup
			var stopped atomic.Int32
			for i := range 10 {
				wg.Go(func() {
					keys := []string{objKey(fmt.Sprintf("a%d", i)), objKey(fmt.Sprintf("b%d", i))}
					_, err := p.CheckDigests(t.Context(), keys, nil)
					if errors.Is(err, tc.want) {
						stopped.Add(1)
					} else if err != nil {
						t.Errorf("unexpected stop: %v", err)
					}
				})
			}
			wg.Wait()
			if stopped.Load() != 8 {
				t.Fatalf("expected 8 local stops, got %d", stopped.Load())
			}
			if n := len(b.callsFor("objects:head")); n != 2 {
				t.Fatalf("got %d HEADs, want 2", n)
			}
			if calls, objects := p.SeedBudgetRemaining(); calls != int64(tc.calls-4) || objects != int64(tc.objects-5) {
				t.Fatalf("remaining %d calls %d objects", calls, objects)
			}
			p.BeginSeedPublish()
			if _, err := p.boundPut(t.Context(), bytes.NewReader([]byte("{}")), objKey("manifest.json"), 2, "A", false); err != nil {
				t.Fatalf("publish: %v", err)
			}
			if _, err := p.CheckDigests(t.Context(), []string{objKey("x")}, nil); !errors.Is(err, tc.want) {
				t.Fatalf("expected local limit even during publish; got %v", err)
			}
			if n := len(b.callsFor("objects:head")); n != 2 {
				t.Fatalf("got %d HEADs, crossed absolute limit", n)
			}
		})
	}
}

// Even a lost response can have spent the whole resolve batch. A stale
// renew answer must not grant that capacity back.
func TestSeedBudgetResolveRetryAndRenew(t *testing.T) {
	noSleep(t)
	p, b := budgetWriter(t, 10, 5)
	hook := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:resolve" {
			w.WriteHeader(http.StatusBadGateway)
			return true
		}
		return hook(op, body, w)
	}
	if err := p.ensureLease(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := p.EnableSeedBudget(.10); err != nil {
		t.Fatal(err)
	}
	_, _, err := p.resolveBatch(t.Context(), []writeRequest{{Key: objKey("a"), Method: "GET"}, {Key: objKey("b"), Method: "GET"}})
	if !errors.Is(err, ErrSeedObjectsLimit) || len(b.callsFor("objects:resolve")) != 1 {
		t.Fatalf("retry exceeded reserve or missed limit: %v", err)
	}
	if err := p.ensureLeaseAt(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if calls, objects := p.SeedBudgetRemaining(); calls != 6 || objects != 2 {
		t.Fatalf("remaining %d calls %d objects", calls, objects)
	}
	p.DisableSeedBudget()
	if _, err := p.CheckDigests(t.Context(), []string{objKey("a"), objKey("b")}, nil); err != nil {
		t.Fatal(err)
	}
}

func TestSeedAdmissionErrorAtLowWater(t *testing.T) {
	for _, tc := range []struct {
		calls, objects int64
		want           error
	}{{9, 0, ErrSeedCallsLimit}, {0, 9, ErrSeedObjectsLimit}, {8, 8, nil}} {
		p, _ := budgetWriter(t, 10, 10)
		if err := p.EnableSeedBudget(.1); err != nil {
			t.Fatal(err)
		}
		p.budget.mu.Lock()
		p.budget.calls, p.budget.objects = tc.calls, tc.objects
		p.budget.mu.Unlock()
		if got := p.SeedAdmissionError(); !errors.Is(got, tc.want) {
			t.Fatalf("used %d/%d: %v", tc.calls, tc.objects, got)
		}
		if calls, objects := p.SeedBudgetRemaining(); calls != 10-tc.calls || objects != 10-tc.objects {
			t.Fatal("admission spent budget")
		}
	}
}

func TestSeedPlanLimit(t *testing.T) {
	p, _ := budgetWriter(t, 10, 10)
	if err := p.EnableSeedBudget(.1); err != nil {
		t.Fatal(err)
	}
	p.desc.MaxBatch = 5
	for _, tc := range []struct {
		calls, objects int64
		want           int
	}{{0, 0, 5}, {8, 7, 2}, {9, 0, 0}, {0, 9, 0}} {
		p.budget.calls, p.budget.objects = tc.calls, tc.objects
		if got := p.SeedPlanLimit(); got != tc.want {
			t.Fatalf("%+v got %d", tc, got)
		}
	}
}
