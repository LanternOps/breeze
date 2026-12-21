package cmdstore

import (
	"bytes"
	"errors"
	"math/rand/v2"
	"os"
	"slices"
	"sync"
	"testing"
	"time"
)

func sameIdentity(a, b Identity) bool {
	return a.StoreID == b.StoreID && a.SessionID == b.SessionID && slices.Equal(a.Lineage, b.Lineage)
}

func smallStore(t *testing.T, root string, c *clocks, lines int) (*Store, Options) {
	t.Helper()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.unacked = lines
	s, _ := mustOpen(t, root, testAgent, opts)
	return s, opts
}

// The caller learns from the call itself that the store rotated, so it can
// reconnect under the new session.
func TestAcceptAndFinishReturnTheIdentityAfterARotation(t *testing.T) {
	for name, call := range map[string]func(*Store, string) (Identity, error){
		"Accept": func(s *Store, id string) (Identity, error) { return s.Accept(id, "x") },
		"Finish": (*Store).Finish,
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := smallStore(t, t.TempDir(), newClocks(), 6)
			old := s.Identity()
			for range 6 {
				got, err := s.Accept(newID(), "x")
				must(t, err)
				if !sameIdentity(got, old) {
					t.Fatalf("identity below the cap = %+v, want %+v", got, old)
				}
			}
			got, err := call(s, newID())
			must(t, err)
			wantUnrelated(t, got, old)
			if !sameIdentity(got, s.Identity()) || !slices.Equal(got.Lineage, []string{got.SessionID}) {
				t.Fatalf("returned %+v, the store has %+v", got, s.Identity())
			}
			got, err = s.Accept("not a UUID", "x")
			if err == nil || !sameIdentity(got, s.Identity()) {
				t.Fatalf("a refused Accept returned %+v, %v; want the current identity", got, err)
			}
		})
	}
}

func TestDisownReturnsTheIdentityItHoldsUnder(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, opts := smallStore(t, root, c, 6)
	s, _ = reopen(t, s, root, testAgent, opts)
	first := s.Identity()
	id, request := newID(), newID()
	got, err := s.Disown(id, request)
	if err != nil || !sameIdentity(got, first) || len(got.Lineage) != 2 {
		t.Fatalf("Disown = %+v, %v; want %+v", got, err, first)
	}
	for s.Identity().StoreID == first.StoreID {
		accept(t, s, newID(), "x")
	}
	got, err = s.Disown(id, request) // recorded before the rotation, which kept it
	if err != nil || !sameIdentity(got, s.Identity()) {
		t.Fatalf("Disown after a rotation = %+v, %v; want %+v", got, err, s.Identity())
	}
	wantUnrelated(t, got, first)
	got, err = s.Disown(id, newID())
	if err == nil || got.StoreID != "" || got.SessionID != "" || got.Lineage != nil {
		t.Fatalf("a refused Disown returned %+v, %v; want no identity", got, err)
	}
}

func TestIdentityIsACopy(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	want := s.Identity().SessionID
	s.Identity().Lineage[0] = "changed"
	if got := s.Identity().Lineage[0]; got != want {
		t.Fatalf("a caller changed the store's lineage to %q", got)
	}
}

// A hung disk must not hang the heartbeat, which reads the identity.
func TestIdentityDoesNotWaitForTheDisk(t *testing.T) {
	for name, hangs := range map[string]func(s *Store, f *os.File) bool{
		"fsync of a command": func(s *Store, f *os.File) bool { return f == s.log.f },
		"compaction":         func(s *Store, f *os.File) bool { return f != s.log.f },
	} {
		t.Run(name, func(t *testing.T) {
			c := newClocks()
			opts := c.options()
			opts.limits = defaultLimits()
			opts.limits.compactBytes = 1 // every append compacts
			s, _ := mustOpen(t, t.TempDir(), testAgent, opts)
			want := s.Identity()
			hung, resume := make(chan struct{}), make(chan struct{})
			var once sync.Once
			watchSyncs(t, func(f *os.File) error {
				if hangs(s, f) {
					once.Do(func() {
						close(hung)
						<-resume
					})
				}
				return nil
			})
			accepted := make(chan error, 1)
			go func() {
				// Enough lines to double the first log, so that it compacts.
				for range 4 {
					if _, err := s.Accept(newID(), "x"); err != nil {
						accepted <- err
						return
					}
				}
				accepted <- nil
			}()
			select {
			case <-hung:
			case err := <-accepted:
				t.Fatalf("no sync to hang in; Accept = %v", err)
			}
			read := make(chan Identity, 1)
			go func() {
				_ = s.Degraded()
				read <- s.Identity()
			}()
			select {
			case got := <-read:
				if !sameIdentity(got, want) {
					t.Errorf("identity = %+v, want %+v", got, want)
				}
			case <-time.After(10 * time.Second):
				t.Error("Identity waits for the disk")
			}
			close(resume)
			must(t, <-accepted)
		})
	}
}

// noSync skips the disk's own syncs, for tests that make thousands.
func noSync(t *testing.T) {
	t.Helper()
	real := fsync
	fsync = func(*os.File) error { return nil }
	t.Cleanup(func() { fsync = real })
}

// history is what the server knows: which sessions took on which command.
type history struct {
	mu       sync.Mutex
	accepted map[string][]string
}

func (h *history) accept(id, session string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.accepted[id] = append(h.accepted[id], session)
}

// trusts reports whether the server would believe, under the given identity,
// that id was never accepted although it was.
func (h *history) trusts(under Identity, id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.ContainsFunc(h.accepted[id], func(session string) bool {
		return slices.Contains(under.Lineage, session)
	})
}

// The property the whole package exists for: Disown never succeeds for a
// command that was accepted, under an identity that lists the accepting
// session. Random commands, restarts, rotations and damage must not break it.
func TestAcceptedCommandIsNeverDisownedUnderATrustedIdentity(t *testing.T) {
	noSync(t)
	var disowned, afterLoss, tails, aside int
	for seed := range uint64(60) {
		rng := rand.New(rand.NewPCG(seed, 14621))
		root, c := t.TempDir(), newClocks()
		s, opts := smallStore(t, root, c, 8+rng.IntN(30))
		h := &history{accepted: map[string][]string{}}
		var ids []string
		for range 150 {
			if len(ids) == 0 || rng.IntN(3) == 0 {
				ids = append(ids, newID())
			}
			id := ids[rng.IntN(len(ids))]
			switch op := rng.IntN(20); {
			case op < 9:
				if under, err := s.Accept(id, "x"); err == nil {
					h.accept(id, under.SessionID)
				}
			case op < 12:
				if len(h.accepted[id]) > 0 { // only a command that ran can finish
					_, _ = s.Finish(id)
				}
			case op < 18:
				under, err := s.Disown(id, newID())
				if err != nil {
					continue
				}
				if h.trusts(under, id) {
					t.Fatalf("seed %d: %s was accepted and then disowned under %+v", seed, id, under)
				}
				disowned++
				if len(h.accepted[id]) > 0 {
					afterLoss++
				}
			default:
				must(t, s.Close())
				if op == 19 {
					damageLog(t, root, func(raw []byte) []byte {
						if rng.IntN(4) == 0 { // anywhere
							raw[rng.IntN(len(raw))] ^= 1 << rng.IntN(8)
							return raw
						}
						from := lineStart(raw, 1)
						if bytes.Count(raw, []byte{'\n'}) > 3 {
							from = lineStart(raw, 1+rng.IntN(3))
						}
						at := from + 1 + rng.IntN(len(raw)-from-2)
						if raw[at-1] == '\n' {
							at++ // a log cut between two lines looks whole
						}
						switch rng.IntN(3) {
						case 0:
							clear(raw[at:])
						case 1:
							raw[at] ^= 1 << rng.IntN(8)
						case 2:
							raw = raw[:at]
						}
						return raw
					})
				}
				var report OpenReport
				s, report = mustOpen(t, root, testAgent, opts)
				if report.TornTailTruncated {
					tails++
				}
				if report.DamagedMovedAside {
					aside++
				}
			}
		}
		must(t, s.Close())
	}
	// Without these the test would prove nothing.
	if disowned < 100 || afterLoss < 20 || tails < 20 || aside < 20 {
		t.Fatalf("%d disowned, %d of them after a loss; %d torn logs, %d stores moved aside", disowned, afterLoss, tails, aside)
	}
}

// The same property while deliveries and a reconcile race for the same ids and
// the store rotates under them.
func TestConcurrentAcceptAndDisownAgreeOnTheIdentity(t *testing.T) {
	noSync(t)
	s, _ := smallStore(t, t.TempDir(), newClocks(), 8)
	h := &history{accepted: map[string][]string{}}
	first := s.Identity().StoreID
	for range 300 {
		id := newID()
		var under Identity
		var disownErr error
		var wg sync.WaitGroup
		wg.Go(func() {
			if got, err := s.Accept(id, "x"); err == nil {
				h.accept(id, got.SessionID)
			} else if !errors.Is(err, ErrAlreadyRecorded) {
				t.Errorf("Accept = %v", err)
			}
		})
		wg.Go(func() { under, disownErr = s.Disown(id, newID()) })
		wg.Go(func() {
			if got := s.Identity(); got.Lineage[len(got.Lineage)-1] != got.SessionID {
				t.Errorf("identity is a mix of two: %+v", got)
			}
		})
		wg.Wait()
		if disownErr == nil && h.trusts(under, id) {
			t.Fatalf("%s was both accepted and disowned under %+v", id, under)
		}
	}
	if s.Identity().StoreID == first {
		t.Fatal("the store never rotated")
	}
}

// The server refuses a hello whose ids are not lower-case UUIDs with dashes:
// packages/shared/src/validators/commandReconcile.ts.
func TestIdentityIDsAreCanonicalUUIDs(t *testing.T) {
	s, _ := smallStore(t, t.TempDir(), newClocks(), 1)
	check := func(when string) {
		t.Helper()
		id := s.Identity()
		for _, got := range append([]string{id.StoreID, id.SessionID}, id.Lineage...) {
			if canonical, valid := canonicalID(got); !valid || canonical != got {
				t.Errorf("%s: %q is not a canonical UUID", when, got)
			}
		}
	}
	check("new store")
	old := s.Identity()
	for range 2 {
		_, err := s.Accept(newID(), "x")
		must(t, err)
	}
	wantUnrelated(t, s.Identity(), old)
	check("after a rotation")
}
