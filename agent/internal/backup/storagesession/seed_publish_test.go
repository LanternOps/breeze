package storagesession

import (
	"bytes"
	"errors"
	"testing"
)

func TestSeedLookaheadCannotSpendPublishReserve(t *testing.T) {
	for _, tc := range []struct {
		name           string
		calls, objects int
		want           error
	}{
		{"calls", 3, 100, ErrSeedCallsLimit}, {"objects", 100, 2, ErrSeedObjectsLimit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, b := budgetWriter(t, tc.calls, tc.objects)
			if err := p.EnableSeedBudget(.1); err != nil {
				t.Fatal(err)
			}
			// The initial renewal accounts for two calls and one object.
			p.BeginSeedPublish()
			if _, err := p.CheckSeedDigests(t.Context(), []string{objKey("file")}, nil); !errors.Is(err, tc.want) || len(b.callsFor("objects:head")) != 0 {
				t.Fatalf("late lookahead spent publish reserve: %v", err)
			}
			if _, err := p.boundPut(t.Context(), bytes.NewReader([]byte("{}")), objKey("manifest.json"), 2, "A", false); err != nil {
				t.Fatal(err)
			}
		})
	}
}
