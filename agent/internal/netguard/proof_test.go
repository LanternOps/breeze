package netguard

import (
	"context"
	"errors"
	"math"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
)

// age makes the session's last proof that old.
func age(s *Session, d time.Duration) {
	p := goodProof{reports: s.hub.reports.Count()}
	if last := s.proof.last.Load(); last != nil {
		p = *last
	}
	p.at = time.Now().Add(-d)
	s.proof.last.Store(&p)
}

func TestAwaitProof_FreshProofCostsNothing(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	age(s, CredentialProofAge-time.Second)
	for _, maxAge := range []time.Duration{CredentialProofAge, ProbeProofAge} {
		if err := s.Binding().AwaitProof(s.Context(), maxAge); err != nil || w.proveCalls(4) != 1 {
			t.Fatal(maxAge, err, w.proveCalls(4))
		}
	}
	age(s, ProbeProofAge-time.Second) // old enough for a credential only
	if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); err != nil || w.proveCalls(4) != 1 {
		t.Fatal(err, w.proveCalls(4))
	}
	if err := s.Binding().AwaitProof(s.Context(), CredentialProofAge); err != nil || w.proveCalls(4) != 2 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestProofAgesAreTheDecidedOnes(t *testing.T) {
	if CredentialProofAge != 5*time.Second || CredentialDatagramAge != 2*time.Second || ProbeProofAge != 15*time.Second {
		t.Fatal(CredentialProofAge, ProbeProofAge)
	}
}

// Another network behind the same port, without any event.
func TestAwaitProof_OldProofAndAnotherGatewayEndsTheSession(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.setProof(4, otherMAC)
	age(s, ProbeProofAge+time.Second)
	if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); !errors.Is(err, ErrNetworkChanged) || !changed(s) || w.proveCalls(4) != 2 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestAwaitProof_ManySendersShareOneProof(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
	age(s, time.Minute)
	var wg sync.WaitGroup
	var mu sync.Mutex
	returned := 0
	for range 200 {
		wg.Go(func() {
			if err := s.Binding().AwaitProof(s.Context(), CredentialProofAge); err != nil {
				t.Error(err)
			}
			mu.Lock()
			returned++
			mu.Unlock()
		})
	}
	waitFor(t, "the proof to start", func() bool { return w.proveCalls(4) == 2 })
	time.Sleep(20 * time.Millisecond)
	mu.Lock()
	early := returned
	mu.Unlock()
	close(release)
	wg.Wait()
	if early != 0 || w.proveCalls(4) != 2 {
		t.Fatalf("%d senders went on before the proof, %d proofs", early, w.proveCalls(4))
	}
}

// A lost frame is no other network, but nothing is sent before a proof succeeds,
// also not by a sender for whom the last good one would be young enough.
func TestAwaitProof_OneFailedProofIsRepeatedWithoutSending(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	var probe sync.WaitGroup
	probeWaited := false
	calls := 0
	w.setProofErr(4, gatewayproof.ErrNoAnswer)
	w.apply(func(w *world) {
		w.onProve = func(uint32) {
			if calls++; calls < 2 {
				return
			}
			done := make(chan struct{})
			probe.Go(func() {
				defer close(done)
				_ = s.Binding().AwaitProof(s.Context(), ProbeProofAge)
			})
			select {
			case <-done:
			case <-time.After(20 * time.Millisecond):
				probeWaited = true
			}
			w.setProof(4, goodMAC)
		}
	})
	age(s, CredentialProofAge+time.Second)
	err := s.Binding().AwaitProof(s.Context(), CredentialProofAge)
	probe.Wait()
	if err != nil || s.Context().Err() != nil || calls != 2 || !probeWaited {
		t.Fatal(err, context.Cause(s.Context()), calls, probeWaited)
	}
}

func TestAwaitProof_TwoFailedProofsEndTheSession(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.setProofErr(4, gatewayproof.ErrNoAnswer)
	age(s, time.Minute)
	err := s.Binding().AwaitProof(s.Context(), ProbeProofAge)
	if !errors.Is(err, ErrNetworkChanged) || !errors.Is(err, gatewayproof.ErrNoAnswer) || !changed(s) || w.proveCalls(4) != 1+proofTries {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestAwaitProof_PanicEndsTheSession(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(func(w *world) { w.onProve = func(uint32) { panic("probe") } })
	age(s, time.Minute)
	if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); !errors.Is(err, ErrNetworkChanged) || !changed(s) {
		t.Fatal(err)
	}
}

// One sender that gives up ends neither the proof nor the session.
func TestAwaitProof_CallerCancelLeavesTheSession(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	ctx, cancel := context.WithCancel(s.Context())
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { cancel(); <-release } })
	age(s, time.Minute)
	if err := s.Binding().AwaitProof(ctx, ProbeProofAge); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(release)
	if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); err != nil || w.proveCalls(4) != 2 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestAwaitProof_WithoutASessionFails(t *testing.T) {
	if err := (Binding{}).AwaitProof(context.Background(), time.Hour); !errors.Is(err, errNoProof) {
		t.Fatal(err)
	}
	ethernet(t)
	s := begin(t)
	s.Close()
	if err := s.Binding().AwaitProof(context.Background(), time.Hour); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

// A proof that began before Reprove was asked says nothing about now.
func TestReprove_DoesNotTakeAnEarlierProof(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
	age(s, time.Minute)
	go func() { _ = s.Binding().AwaitProof(s.Context(), ProbeProofAge) }()
	waitFor(t, "the first proof", func() bool { return w.proveCalls(4) == 2 })
	done := make(chan error, 1)
	go func() { done <- s.Reprove(context.Background()) }()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if err := <-done; err != nil || w.proveCalls(4) != 3 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestOlderOf(t *testing.T) {
	for name, c := range map[string]struct{ monotonic, wall, want time.Duration }{
		"both":                       {3 * time.Second, 3 * time.Second, 3 * time.Second},
		"slept, monotonic stood":     {time.Second, time.Hour, time.Hour},
		"wall clock set back a bit":  {4 * time.Second, time.Second, 4 * time.Second},
		"wall clock set back beyond": {time.Second, -time.Hour, math.MaxInt64},
	} {
		if got := olderOf(c.monotonic, c.wall); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
	if proofAge(time.Time{}) < 1000*time.Hour {
		t.Error("no proof is not old")
	}
}

// What the rule costs: 64 workers that send for one minute without a pause need
// one proof per CredentialProofAge, and not one each. The clock is not real.
func TestAwaitProof_RateDoesNotDependOnTheWorkers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		var wg sync.WaitGroup
		for range 64 {
			wg.Go(func() {
				for end := time.Now().Add(time.Minute); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
					if s.Binding().AwaitProof(s.Context(), CredentialProofAge) != nil {
						t.Error("refused")
						return
					}
				}
			})
		}
		wg.Wait()
		if n := w.proveCalls(4) - 1; n < 10 || n > 12 {
			t.Fatalf("%d proofs in a minute", n)
		}
		s.Close()
	})
}

// The clock of Windows may not move between two proofs. The clock here stands
// still.
func TestReprove_ProvesAgainWithinOneTickOfTheClock(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		s := begin(t)
		if err := s.Reprove(context.Background()); err != nil || w.proveCalls(4) != 2 {
			t.Fatal(err, w.proveCalls(4))
		}
		w.setProof(4, otherMAC)
		if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) || !changed(s) {
			t.Fatal(err)
		}
	})
}
