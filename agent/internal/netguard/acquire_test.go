package netguard

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/gatewayproof"
)

func acquire(t *testing.T, expected ...ExpectedGateway) *Lease {
	t.Helper()
	if expected == nil {
		expected = []ExpectedGateway{gwA}
	}
	l, err := Acquire(context.Background(), expected)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(l.Release)
	return l
}

// left is what of the pool and the hub is still there.
func left() (sessions, shares, starts int) {
	sharedHub.mu.Lock()
	sessions = len(sharedHub.sessions)
	sharedHub.mu.Unlock()
	sharedPool.mu.Lock()
	defer sharedPool.mu.Unlock()
	return sessions, len(sharedPool.shares), len(sharedPool.starts)
}

func wantNothingLeft(t *testing.T) {
	t.Helper()
	if sessions, shares, starts := left(); sessions+shares+starts != 0 {
		t.Fatalf("%d sessions, %d shares and %d starts stay behind", sessions, shares, starts)
	}
}

// Twenty checks at once cost one proof, and each gets the names it gave itself.
func TestAcquire_ChecksAtOnceShareOneProof(t *testing.T) {
	w := ethernet(t)
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			own := gwA
			own.NetworkID, own.GatewayID = fmt.Sprint("n-", i), fmt.Sprint("g-", i)
			l, err := Acquire(context.Background(), []ExpectedGateway{own})
			if err != nil {
				t.Error(err)
				return
			}
			defer l.Release()
			b := l.Binding()
			if b.NetworkID != own.NetworkID || b.GatewayID != own.GatewayID || b.InterfaceIndex != 4 || l.Confirm(context.Background(), true) != nil {
				t.Error(b)
			}
		})
	}
	waitFor(t, "the proof", func() bool { return w.proveCalls(4) == 1 })
	time.Sleep(20 * time.Millisecond)
	close(release)
	wg.Wait()
	if w.proveCalls(4) != 1 {
		t.Fatal(w.proveCalls(4))
	}
}

func TestAcquire_ACheckEveryTenSecondsProvesEverySecondTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		for range 12 { // two minutes
			l := acquire(t)
			if err := l.Confirm(context.Background(), true); err != nil {
				t.Fatal(err)
			}
			l.Release()
			time.Sleep(10 * time.Second)
		}
		if n := w.proveCalls(4); n != 6 {
			t.Fatalf("%d proofs", n)
		}
		time.Sleep(ProbeProofAge)
		synctest.Wait()
		wantNothingLeft(t)
	})
}

func TestAcquire_ARefusalIsSharedToo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		w.setProof(4, otherMAC)
		release := make(chan struct{})
		w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
		var wg sync.WaitGroup
		for range 20 {
			wg.Go(func() {
				var mismatch *MismatchError
				if l, err := Acquire(context.Background(), []ExpectedGateway{gwA}); l != nil || !errors.As(err, &mismatch) || len(mismatch.Observed) != 2 {
					t.Error(l, err)
				}
			})
		}
		synctest.Wait()
		close(release)
		wg.Wait()
		if w.proveCalls(4) != 1 {
			t.Fatal(w.proveCalls(4))
		}
		wantNothingLeft(t)
		// It is not kept: the next check asks again.
		w.setProof(4, goodMAC)
		acquire(t).Release()
		time.Sleep(time.Minute)
		synctest.Wait()
	})
}

func TestAcquire_ACallersContextEndsOnlyItsOwnWait(t *testing.T) {
	w := ethernet(t)
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
	ctx, cancel := context.WithCancel(context.Background())
	gone, stays := make(chan error, 1), make(chan error, 1)
	go func() { _, err := Acquire(ctx, []ExpectedGateway{gwA}); gone <- err }()
	waitFor(t, "the proof", func() bool { return w.proveCalls(4) == 1 })
	go func() {
		l, err := Acquire(context.Background(), []ExpectedGateway{gwA})
		if err == nil {
			l.Release()
		}
		stays <- err
	}()
	cancel()
	if err := <-gone; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(release)
	if err := <-stays; err != nil || w.proveCalls(4) != 1 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestAcquire_ACallersContextEndsOnlyItsOwnLease(t *testing.T) {
	ethernet(t)
	ctx, cancel := context.WithCancel(context.Background())
	mine, err := Acquire(ctx, []ExpectedGateway{gwA})
	if err != nil {
		t.Fatal(err)
	}
	defer mine.Release()
	other := acquire(t)
	cancel()
	<-mine.Context().Done()
	b := mine.Binding()
	if b.MaySend("probe") || b.AwaitProof(context.Background(), time.Hour) == nil || mine.Confirm(context.Background(), true) == nil {
		t.Fatal("the lease goes on")
	}
	if b := other.Binding(); other.Context().Err() != nil || !b.MaySend("probe") || other.Confirm(context.Background(), true) != nil {
		t.Fatal("the other lease ended")
	}
}

func TestLease_NothingIsSentAfterRelease(t *testing.T) {
	ethernet(t)
	l, other := acquire(t), acquire(t)
	b := l.Binding()
	if !b.MaySend("probe") || b.AwaitProof(context.Background(), ProbeProofAge) != nil {
		t.Fatal("held")
	}
	l.Release()
	l.Release() // counts once
	if b.MaySend("probe") || b.AwaitProof(context.Background(), ProbeProofAge) == nil || l.Context().Err() == nil {
		t.Fatal("may send")
	}
	if other.Context().Err() != nil || len(sharedPool.shares) != 1 || sharedPool.shares[0].leases != 1 {
		t.Fatal("the other lease was released")
	}
}

// The session outlives the last lease for as long as its proof is of use.
func TestAcquire_TheIdleSessionEndsWithItsProof(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		time.Sleep(9 * time.Second)
		l.Release()
		time.Sleep(5900 * time.Millisecond)
		if sessions, shares, _ := left(); sessions != 1 || shares != 1 {
			t.Fatal("closed early", sessions, shares)
		}
		time.Sleep(200 * time.Millisecond)
		synctest.Wait()
		wantNothingLeft(t)
		if l.share.session.ctx.Err() == nil {
			t.Fatal("the session lives")
		}
		// With an old proof there is nothing to keep.
		l = acquire(t)
		time.Sleep(time.Minute)
		l.Release()
		wantNothingLeft(t)
		if w.proveCalls(4) != 2 {
			t.Fatal(w.proveCalls(4))
		}
	})
}

func TestAcquire_AnIdleSessionThatEndsLeavesAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		acquire(t).Release()
		w.apply(dropIndex(4))
		w.fire(t)
		time.Sleep(time.Second)
		synctest.Wait()
		wantNothingLeft(t)
	})
}

// The device was moved, and nothing reported it. A check that finds the old session
// is told which network it is on now.
func TestAcquire_AfterASilentMoveIsAMismatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		long := acquire(t)
		time.Sleep(ProbeProofAge + time.Second)
		w.setProof(4, otherMAC)
		var mismatch *MismatchError
		if l, err := Acquire(context.Background(), []ExpectedGateway{gwA}); l != nil || !errors.As(err, &mismatch) {
			t.Fatal(l, err)
		}
		if long.Context().Err() == nil {
			t.Fatal("the lease on the old network lives")
		}
		long.Release()
		wantNothingLeft(t)
	})
}

func TestAcquire_AnotherGatewayIsNotShared(t *testing.T) {
	w := ethernet(t)
	first := acquire(t)
	sameAddress := gwA
	sameAddress.MAC = mac(otherMAC)
	var mismatch *MismatchError
	if l, err := Acquire(context.Background(), []ExpectedGateway{sameAddress}); l != nil || !errors.As(err, &mismatch) || w.proveCalls(4) != 2 {
		t.Fatal(l, err, w.proveCalls(4))
	}
	w.setProof(7, otherMAC)
	wifi := ExpectedGateway{NetworkID: "n-2", GatewayID: "g-2", Address: addr("10.1.2.100"), MAC: mac(otherMAC)}
	second := acquire(t, wifi)
	if second.share == first.share || second.Binding().InterfaceIndex != 7 {
		t.Fatal(second.Binding())
	}
	// One of several is enough.
	if both := acquire(t, wifi, gwA); both.share != first.share || both.Binding().GatewayID != "g-1" || w.proveCalls(4) != 2 || w.proveCalls(7) != 1 {
		t.Fatal(both.Binding(), w.proveCalls(4), w.proveCalls(7))
	}
}

func TestBegin_NeverSharesASession(t *testing.T) {
	w := ethernet(t)
	l := acquire(t)
	s := begin(t)
	if s == l.share.session || w.proveCalls(4) != 2 {
		t.Fatal(w.proveCalls(4))
	}
	s.Close()
	if l.Context().Err() != nil {
		t.Fatal("the scan ended the lease")
	}
	l.Release()
	begin(t)
	if w.proveCalls(4) != 3 {
		t.Fatal(w.proveCalls(4))
	}
}

func TestAcquire_APanicWhileItStartsIsARefusal(t *testing.T) {
	w := ethernet(t)
	w.apply(func(w *world) { w.onProve = func(uint32) { panic("s3cret") } })
	if l, err := Acquire(context.Background(), []ExpectedGateway{gwA}); l != nil || !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(l, err)
	}
	wantNothingLeft(t)
	w.apply(func(w *world) { w.onProve = nil })
	acquire(t)
}

// Reads and proofs that are slow, but none too slow on its own.
func TestAcquire_AStartHasAnEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newWorld(t)
		for i := range 12 {
			w.atts = append(w.atts, att(fmt.Sprint("eth", i), uint32(i+1), "192.168.1.57/24", "192.168.1.1", false))
		}
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(2500 * time.Millisecond) } })
		began := time.Now()
		l, err := Acquire(context.Background(), []ExpectedGateway{gwA})
		if l != nil || !errors.Is(err, errStartTooLong) || !errors.Is(err, ErrNetworkChanged) || time.Since(began) > startLimit+ProveTimeout {
			t.Fatal(l, err, time.Since(began))
		}
		wantNothingLeft(t)
	})
}

func TestConfirm_AnsweredAsksForAStandingProof(t *testing.T) {
	w := ethernet(t)
	l := acquire(t)
	if err := l.Confirm(context.Background(), true); err != nil || w.proveCalls(4) != 1 {
		t.Fatal(err, w.proveCalls(4))
	}
	w.fire(t) // nothing changed, but only a new proof tells
	if err := l.Confirm(context.Background(), true); err != nil || w.proveCalls(4) != 2 {
		t.Fatal(err, w.proveCalls(4))
	}
	age(l.share.session, ProbeProofAge+time.Second)
	if err := l.Confirm(context.Background(), true); err != nil || w.proveCalls(4) != 3 {
		t.Fatal(err, w.proveCalls(4))
	}
	w.apply(dropIndex(4))
	w.fire(t)
	if err := l.Confirm(context.Background(), true); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

// Whatever the age of the last proof: it began before the probe ended.
func TestConfirm_UnansweredAsksForAProofThatBeginsAfterwards(t *testing.T) {
	w := ethernet(t)
	l := acquire(t)
	if err := l.Confirm(context.Background(), false); err != nil || w.proveCalls(4) != 2 {
		t.Fatal(err, w.proveCalls(4))
	}
	// One that is under way began before as well.
	release := make(chan struct{})
	w.apply(func(w *world) { w.onProve = func(uint32) { <-release } })
	age(l.share.session, time.Minute)
	go func() { _ = l.Binding().AwaitProof(l.Context(), ProbeProofAge) }()
	waitFor(t, "the proof under way", func() bool { return w.proveCalls(4) == 3 })
	done := make(chan error, 1)
	go func() { done <- l.Confirm(context.Background(), false) }()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if err := <-done; err != nil || w.proveCalls(4) != 4 {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestConfirm_UnansweredFailsWithoutTheGateway(t *testing.T) {
	for name, move := range map[string]func(*world){
		"another gateway": func(w *world) { w.setProof(4, otherMAC) },
		"no answer":       func(w *world) { w.setProofErr(4, gatewayproof.ErrNoAnswer) },
	} {
		t.Run(name, func(t *testing.T) {
			w := ethernet(t)
			l := acquire(t)
			move(w)
			if err := l.Confirm(context.Background(), false); !errors.Is(err, ErrNetworkChanged) {
				t.Fatal(err)
			}
		})
	}
}

// Confirm gives up its own wait, and not the session of the others.
func TestConfirm_HasAnEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(2 * time.Second) } })
		if err := l.Confirm(ctx, false); !errors.Is(err, context.DeadlineExceeded) || l.Context().Err() != nil {
			t.Fatal(err, l.Context().Err())
		}
		w.apply(func(w *world) { w.onProve = nil })
		if err := l.Confirm(context.Background(), false); err != nil {
			t.Fatal(err)
		}
		l.Release()
	})
}

// Also when the proof itself does not end.
func TestConfirm_HasALimitOfItsOwn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := ethernet(t)
		l := acquire(t)
		w.apply(func(w *world) { w.onProve = func(uint32) { time.Sleep(time.Minute) } })
		began := time.Now()
		if err := l.Confirm(context.Background(), false); !errors.Is(err, errConfirmTooLong) || time.Since(began) != confirmLimit {
			t.Fatal(err, time.Since(began))
		}
		l.Release()
		time.Sleep(time.Minute) // the proof that was given up ends
		synctest.Wait()
	})
}

// Nothing watches the name servers of the interface, so a session is not shared for
// ever by checks that follow one another.
func TestAcquire_ASessionTakesNewLeasesForALimitedTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ethernet(t)
		first := acquire(t)
		sessions := map[*Session]bool{first.share.session: true}
		for range 31 { // over five minutes, and never idle
			time.Sleep(10 * time.Second)
			l := acquire(t)
			sessions[l.share.session] = true
			l.Release()
		}
		if len(sessions) != 2 || first.Context().Err() != nil {
			t.Fatal(len(sessions), first.Context().Err())
		}
		first.Release()
		time.Sleep(ProbeProofAge)
		synctest.Wait()
		wantNothingLeft(t)
	})
}
