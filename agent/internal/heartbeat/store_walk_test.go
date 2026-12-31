package heartbeat

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// walkServer is what a server knows that asks as often as it may: under which
// sessions it handed each command over, and what the hello of the current
// connection said.
type walkServer struct {
	handedOver map[string][]string
	session    string // the connection's, "" for none
	hello      *cmdstore.Identity
}

func (s *walkServer) connect(p *intakeAgentProcess) {
	guard := p.commandJournal.store
	s.session, s.hello = guard.Session(), nil
	if identity := p.store.Identity(); s.session == identity.SessionID && !p.store.Degraded() {
		s.hello = &identity
	}
}

// believes reports whether the server would act on never_accepted for id.
func (s *walkServer) believes(id string) bool {
	return s.hello != nil && len(s.handedOver[id]) > 0 && !slices.ContainsFunc(s.handedOver[id], func(session string) bool {
		return !slices.Contains(s.hello.Lineage, session)
	})
}

// The property command reconcile stands on, for an agent whose disk comes and
// goes and which trusts its store again as soon as it may: never_accepted is not
// said, where the server would believe it, of a command that ran, and no command
// runs twice. Here the server notes the session also for what it hands over on a
// connection that offers no reconcile, whose commands run without a record.
//
// One case is left out, and counted: the process ends after such a run and before
// its store has a new identity. Nothing on disk tells of the run then. That is why
// a real server notes such a delivery as one to an unknown session (#14985).
func TestNoFalseNeverAcceptedWhileTheDiskComesAndGoes(t *testing.T) {
	var said, unlisted, renewed, leftOut, restarts int
	for seed := range uint64(5) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			rng := rand.New(rand.NewPCG(seed, 15086))
			var mu sync.Mutex
			ran := map[string]int{}
			ranTimes := func(id string) int { mu.Lock(); defer mu.Unlock(); return ran[id] }
			run := func(cmd Command) tools.CommandResult {
				mu.Lock()
				defer mu.Unlock()
				ran[cmd.ID]++
				return completed()
			}
			url, root := newRestAPI(t, 403).URL, t.TempDir()
			var disk atomic.Int32 // 0 works, 1 fails at once, 2 fails late
			start := func(p *intakeAgentProcess) *intakeAgentProcess {
				if p == nil {
					p = startIntakeProcess(t, url, root, run)
				} else {
					p = p.restart(t, url, run)
				}
				guard := p.commandJournal.store
				guard.setWait(10 * time.Millisecond)
				guard.resumeAfter, guard.resumeMax = time.Millisecond, time.Millisecond
				p.store.hook(func(string, string) error {
					switch disk.Load() {
					case 2:
						time.Sleep(20 * time.Millisecond)
						fallthrough
					case 1:
						return fmt.Errorf("%w: %w", cmdstore.ErrNotDurable, errors.New("no space left on device"))
					}
					return nil
				}, nil)
				return p
			}
			p := start(nil)
			server := &walkServer{handedOver: map[string][]string{}}
			server.connect(p)
			blind := map[string]bool{} // ran unlisted in a process that ended too soon
			// lacks lists what ran, is not on record, and was handed over under a session
			// the store still answers for. It waits for what is under way, late records
			// first, as they can start a try: after that no session comes back until the
			// walk goes on.
			lacks := func() (ids []string) {
				p.commandJournal.store.lates.Wait()
				p.awaitTry(t)
				lineage := p.store.Identity().Lineage
				for id, sessions := range server.handedOver {
					_, listed := p.store.Lookup(id)
					if !listed && !blind[id] && ranTimes(id) > 0 && slices.ContainsFunc(sessions, func(s string) bool { return slices.Contains(lineage, s) }) {
						ids = append(ids, id)
					}
				}
				return ids
			}
			deliver := func(id, redeliveryOf string, offered bool) {
				server.handedOver[id] = append(server.handedOver[id], server.session)
				p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: server.session,
					RedeliveryOf: redeliveryOf, Reconcile: websocket.KnownReconcileOffer(offered)})
				if _, gen, ok := p.resultOutbox.fetch(id); ok && rng.IntN(2) == 0 {
					p.resultOutbox.Ack(id, gen) // it could not be stored either
				}
			}

			store := p.store.Identity().StoreID
			var ids []string
			for range 250 {
				if now := p.store.Identity().StoreID; now != store {
					store = now
					renewed++
				}
				switch op := rng.IntN(20); {
				case op < 7:
					if len(ids) == 0 || rng.IntN(4) > 0 {
						ids = append(ids, uuid.NewString())
					}
					deliver(ids[len(ids)-1-rng.IntN(min(3, len(ids)))], "", rng.IntN(2) == 0)
				case op < 8: // handed over, and lost on its way
					id := uuid.NewString()
					ids = append(ids, id)
					server.handedOver[id] = append(server.handedOver[id], server.session)
				case op < 9:
					disk.Store(int32(1 + rng.IntN(2)))
				case op < 11:
					disk.Store(0)
				case op < 14:
					time.Sleep(2 * time.Millisecond)
					p.commandJournal.store.mend(time.Nanosecond)
					if rng.IntN(2) == 0 { // or it goes on beside what follows
						p.awaitTry(t)
					}
				case op < 16:
					server.connect(p)
				case op < 17:
					if rng.IntN(2) == 0 {
						continue
					}
					missing := lacks()
					if len(missing) > 0 && p.commandJournal.Session() != "" {
						t.Fatalf("names a session, and its store lacks %v", missing)
					}
					for _, id := range missing {
						blind[id] = true
						leftOut++
					}
					restarts++
					p = start(p)
					server.connect(p)
				default:
					for _, id := range ids {
						if !server.believes(id) || blind[id] {
							continue
						}
						if _, listed := p.store.Lookup(id); !listed && ranTimes(id) > 0 {
							unlisted++
						}
						request := uuid.NewString()
						state, _ := p.reconcileState(id, deliveryTestType, request, server.hello.StoreID, time.Now().Add(time.Second))
						if state != websocket.ReconcileNeverAccepted {
							continue
						}
						said++
						if n := ranTimes(id); n > 0 {
							t.Fatalf("never_accepted for %s, which ran %d times", id, n)
						}
						if rng.IntN(2) == 0 {
							deliver(id, request, true)
						}
					}
				}
			}
			if missing := lacks(); len(missing) > 0 && p.commandJournal.Session() != "" {
				t.Fatalf("names a session, and its store lacks %v", missing)
			}
			for id := range server.handedOver {
				if n := ranTimes(id); n > 1 && !blind[id] {
					t.Errorf("%s ran %d times", id, n)
				}
			}
		})
	}
	// Without these it would prove nothing.
	if said < 5 || unlisted < 3 || renewed < 10 || restarts < 8 {
		t.Fatalf("%d never_accepted, %d questions about an unlisted run, %d new identities, %d left out in %d restarts",
			said, unlisted, renewed, leftOut, restarts)
	}
	t.Logf("%d never_accepted, %d questions about an unlisted run, %d new identities, %d left out in %d restarts",
		said, unlisted, renewed, leftOut, restarts)
}
