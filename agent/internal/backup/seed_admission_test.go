package backup

import (
	"math"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type admissionSession struct {
	remaining time.Duration
	limit     error
}

func (s *admissionSession) TimeUntilDeadline() time.Duration { return s.remaining }
func (s *admissionSession) SeedAdmissionError() error        { return s.limit }

func TestSeedAdmissionClockAndRate(t *testing.T) {
	now := time.Unix(0, 0)
	a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 60}, nil, func() time.Time { return now })
	now = now.Add(time.Hour) // inventory doesn't count
	if got := a.check(); got != "" {
		t.Fatal(got)
	}
	now = now.Add(time.Second)
	// No useful sample yet. Bootstrap under the ordinary hard stop.
	a.observe(0, time.Second)
	a.observe(1, 0)
	if got := a.admit(42); got != "" || a.dedicated || a.deadline() != now.Add(59*time.Second) {
		t.Fatalf("bootstrap %s, deadline %v", got, a.deadline())
	}
	a.observe(10, time.Second)
	a.observe(30, time.Second)
	if a.rate() != 20 {
		t.Fatalf("rate %v", a.rate())
	}
	if got := a.admit(1179); got != "" {
		t.Fatal(got)
	}
	if got := a.admit(1180); got != "slice_time" {
		t.Fatalf("exact fit: %q", got)
	}
	if got := a.admit(math.MaxInt64); got != "too_large_for_session" {
		t.Fatalf("overflow: %q", got)
	}
	now = now.Add(8 * time.Hour)
	if got := a.expired(); got != "hard_stop" {
		t.Fatalf("wake: %q", got)
	}
}

func TestSeedAdmissionSession(t *testing.T) {
	now := time.Unix(0, 0)
	session := &admissionSession{remaining: time.Minute}
	a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 60, ReserveSeconds: 10}, session, func() time.Time { return now })
	for _, tc := range []struct {
		limit error
		want  string
	}{{providers.ErrSeedCallsLimit, "calls"}, {providers.ErrSeedObjectsLimit, "objects"}} {
		session.limit = tc.limit
		if got := a.admit(1); got != tc.want {
			t.Fatalf("limit %v got %q", tc.limit, got)
		}
	}
	session.limit = nil
	a.observe(1, time.Second)
	session.remaining = 30 * time.Second
	if got := a.admit(20); got != "session_time" {
		t.Fatalf("remaining: %q", got)
	}
	if got := a.admit(50); got != "too_large_for_session" {
		t.Fatalf("full session: %q", got)
	}
	session.remaining = 10 * time.Second
	if got := a.expired(); got != "session_time" {
		t.Fatalf("reserve: %q", got)
	}
}

func TestSeedAdmissionDedicated(t *testing.T) {
	now := time.Unix(0, 0)
	session := &admissionSession{remaining: 2 * time.Hour}
	for _, window := range []int{5, 10, 90, 120, 7200} {
		closes := now.Add(time.Duration(window) * time.Second)
		a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 60, WindowClosesAt: &closes, ReserveSeconds: 60}, session, func() time.Time { return now })
		if got := a.minimum(); (got != "") != (window < 10) {
			t.Fatalf("minimum %d: %q", window, got)
		}
		a.priorRate = 1
		if got := a.admit(90); window <= 90 {
			if got != "slice_time" {
				t.Fatalf("window %d: %q", window, got)
			}
		} else {
			want := now.Add(min(closes.Sub(now), 119*time.Minute))
			if got != "" || !a.dedicated || a.deadline() != want {
				t.Fatalf("window %d: %q deadline %v", window, got, a.deadline())
			}
			if got := a.admit(0); got != "slice_time" {
				t.Fatalf("dedicated admitted sibling %q", got)
			}
		}
	}
}

func TestSeedAdmissionBootstrapRetry(t *testing.T) {
	now := time.Unix(0, 0)
	block := &SeedBlock{SliceMaxSeconds: 60}
	a := newSeedAdmission(block, nil, func() time.Time { return now })
	if got := a.admit(1024); got != "" {
		t.Fatal(got)
	}
	now = now.Add(time.Minute)
	b := newSeedAdmission(block, nil, func() time.Time { return now })
	b.priorRate = a.retryRate(1024)
	if got := b.admit(1024); got != "" || !b.dedicated {
		t.Fatalf("retry %q, dedicated=%v", got, b.dedicated)
	}
}

func TestSeedAdmissionDedicatesNextSliceOnly(t *testing.T) {
	now := time.Unix(0, 0)
	clock := func() time.Time { return now }
	block := &SeedBlock{SliceMaxSeconds: 60, ReserveSeconds: 15}
	a := newSeedAdmission(block, nil, clock)
	if got := a.admit(20); got != "" {
		t.Fatal(got)
	}
	now = now.Add(2 * time.Second)
	a.observe(20, 2*time.Second)
	if got := a.admit(610); got != "slice_time" || a.dedicated {
		t.Fatalf("oversize after one transfer: %q", got)
	}
	b := newSeedAdmission(block, nil, clock)
	b.priorRate = a.rate()
	if got := b.admit(610); got != "" || !b.dedicated {
		t.Fatalf("oversize first: %q", got)
	}
	now = now.Add(24*time.Hour - 15*time.Second)
	if got := b.expired(); got != "session_time" {
		t.Fatalf("dedicated exceeded reserve: %q", got)
	}
}

func TestSeedAdmissionDedicatedDefersForFreshSession(t *testing.T) {
	now := time.Unix(0, 0)
	session := &admissionSession{remaining: time.Hour}
	a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 60, ReserveSeconds: 10}, session, func() time.Time { return now })
	a.priorRate = 1
	session.remaining = 100 * time.Second
	if got := a.admit(90); got != "session_time" {
		t.Fatalf("dedicated would spend reserve: %q", got)
	}
}
