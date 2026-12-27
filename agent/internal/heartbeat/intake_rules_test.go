package heartbeat

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// When a command may be refused for want of a record, and how long it waits
// before that. The server asks about commands only where it offered reconcile,
// so only there is a command that ran without a record a danger.

// startConnected is an agent process with a live websocket to a server that
// offers these capabilities in its welcome.
func startConnected(t *testing.T, capabilities ...string) (*intakeAgentProcess, *restAPI) {
	t.Helper()
	api := newRestAPI(t, 403)
	api.capabilities = capabilities
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	ws := connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the server's side of the connection", func() bool { return api.connections() == 1 })
	for _, name := range capabilities {
		awaitCond(t, "the welcome", func() bool { return ws.HasServerCapability(name) })
	}
	return p, api
}

func storeFull(call, _ string) error {
	if call == "Intake" {
		return fmt.Errorf("%w: no space left on device", cmdstore.ErrNotDurable)
	}
	return nil
}

// serverSends hands commands to the agent as the server does on that path.
var serverSends = map[string]func(t *testing.T, p *intakeAgentProcess, api *restAPI, ids ...string){
	"websocket": func(t *testing.T, _ *intakeAgentProcess, api *restAPI, ids ...string) {
		for _, id := range ids {
			api.write(t, map[string]any{"id": id, "type": deliveryTestType})
		}
	},
	"heartbeat": func(_ *testing.T, p *intakeAgentProcess, _ *restAPI, ids ...string) {
		session := p.heartbeatSession()
		cmds := make([]Command, len(ids))
		for i, id := range ids {
			cmds[i] = Command{ID: id, Type: deliveryTestType, session: session}
		}
		p.takePolled(cmds)
	},
}

func newIDs(n int) []string {
	ids := make([]string, n)
	for i := range ids {
		ids[i] = uuid.NewString()
	}
	return ids
}

// refusals counts the commands the server was told were not recorded.
func refusals(api *restAPI, ids []string) (n int) {
	for _, id := range ids {
		for _, res := range api.submitted(id) {
			if strings.HasPrefix(res.Error, "acceptance_not_recorded") {
				n++
				break
			}
		}
	}
	return n
}

func (p *intakeAgentProcess) wantEachRunOnce(t *testing.T, api *restAPI, ids []string) {
	t.Helper()
	awaitCond(t, "every command to run or be refused", func() bool {
		ran := 0
		for _, id := range ids {
			ran += min(1, p.runs.of(id))
		}
		return ran+refusals(api, ids) >= len(ids)
	})
	if n := refusals(api, ids); n > 0 {
		t.Fatalf("%d of %d commands refused", n, len(ids))
	}
	p.awaitOver(t, ids...)
	for _, id := range ids {
		p.wantRuns(t, id, 1)
	}
}

// awaitOver returns once nothing is written for these commands any more: a run is
// counted when it starts.
func (p *intakeAgentProcess) awaitOver(t *testing.T, ids ...string) {
	t.Helper()
	for _, id := range ids {
		awaitCond(t, "the command to be over", func() bool { cmd, _ := p.handled.get(id); return cmd.over })
	}
}

// A server without reconcile never asks, so a full disk costs it nothing: no
// command, and no connection.
func TestServerWithoutReconcile_FullDiskRefusesNothing(t *testing.T) {
	for name, send := range serverSends {
		t.Run(name, func(t *testing.T) {
			p, api := startConnected(t)
			p.store.hook(storeFull, nil)
			ids := newIDs(3)
			send(t, p, api, ids...)
			p.wantEachRunOnce(t, api, ids)
			time.Sleep(sessionAnnounceDelay + 500*time.Millisecond)
			if n := api.connections(); n != 1 {
				t.Fatalf("%d connections: the agent reconnected for a session nobody reads", n)
			}
		})
	}
}

// One slow flush delays the commands behind it. It fails none.
func TestOneSlowFlushRefusesNothing(t *testing.T) {
	for name, send := range serverSends {
		t.Run(name, func(t *testing.T) {
			p, api := startConnected(t, websocket.CommandReconcileCapability)
			p.commandJournal.store.wait = 100 * time.Millisecond
			var slow atomic.Bool
			p.store.hook(func(call, _ string) error {
				if call == "Intake" && !slow.Swap(true) {
					time.Sleep(300 * time.Millisecond)
				}
				return nil
			}, nil)
			ids := newIDs(10)
			send(t, p, api, ids...)
			p.wantEachRunOnce(t, api, ids)
			for _, id := range ids {
				if _, ok := p.store.Lookup(id); !ok {
					t.Fatalf("%s ran without a record", id)
				}
			}
		})
	}
}

// The store has one lock, so commands wait for each other's flushes. That
// says nothing about the disk while it answers.
func TestQueueForTheStoreIsNotAStall(t *testing.T) {
	p, api := startConnected(t, websocket.CommandReconcileCapability)
	p.commandJournal.store.wait = 3 * time.Second // longer than any one flush, shorter than all
	turn := make(chan struct{}, 1)
	p.store.hook(func(string, string) error {
		turn <- struct{}{}
		time.Sleep(85 * time.Millisecond)
		<-turn
		return nil
	}, nil)
	ids := newIDs(37)
	serverSends["websocket"](t, p, api, ids...)
	p.wantEachRunOnce(t, api, ids)
	if p.commandJournal.Session() == "" {
		t.Fatal("the session was withdrawn although the store answered all the time")
	}
}

// What stops other work, or only asks, is not held up by the disk.
func TestLifecycleCommandsNeitherWaitForTheDiskNorAreRefused(t *testing.T) {
	for _, typ := range []string{tools.CmdScriptCancel, tools.CmdScriptListRunning, tools.CmdNetworkDiagnosticCancel} {
		for _, fault := range []string{"full", "hanging"} {
			t.Run(typ+" "+fault, func(t *testing.T) {
				prev := handlerRegistry[typ]
				handlerRegistry[typ] = func(*Heartbeat, Command) tools.CommandResult { return completed() }
				defer func() { handlerRegistry[typ] = prev }()
				p, _ := startConnected(t, websocket.CommandReconcileCapability)
				p.commandJournal.store.patient()
				if fault == "full" {
					p.store.hook(storeFull, nil)
				} else {
					p.stall(t)
				}
				answered := make(chan websocket.CommandResult, 1)
				p.background(func() {
					answered <- p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: typ,
						Payload: map[string]any{"executionId": uuid.NewString()}, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
				})
				select {
				case res := <-answered:
					if res.Status != "completed" {
						t.Fatalf("answered %+v", res)
					}
				case <-time.After(hangs):
					t.Fatal("it waits for the disk")
				}
			})
		}
	}
}

// What a heartbeat brings under the session it named needs its record, whatever
// has become of the connection that offered reconcile meanwhile.
func TestCommandOfABeatThatNamedASessionNeedsItsRecord(t *testing.T) {
	p, api := startConnected(t, websocket.CommandReconcileCapability)
	p.store.hook(storeFull, nil)
	session := p.commandJournal.Session()
	p.wsClient.Stop()
	id := uuid.NewString()
	p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: session}})
	awaitCond(t, "the refusal", func() bool { return refusals(api, []string{id}) == 1 })
	p.wantRuns(t, id, 0)
}

// Without a session on its delivery a command is never asked about, so it is not
// refused either, not even by a server that offers reconcile.
func TestNoSessionNoRefusal(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), nil)
	p.store.hook(storeFull, nil)
	id := uuid.NewString()
	p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, Reconcile: websocket.KnownReconcileOffer(true)})
	p.wantRuns(t, id, 1)
}

// While the disk is stuck, a command that must be recorded waits for it, as long
// as it may, and then runs on its record. One that need not be recorded waits for
// nothing but its turn, and its record follows.
func TestWhoWaitsForAStuckDisk(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		session := p.commandJournal.Session()
		p.commandJournal.store.wait = time.Second
		release := p.stall(t)
		// Its wait can end a moment before the write that it started counts as
		// stalled: the next one finds out then.
		awaitCond(t, "the disk to count as stuck", func() bool {
			deliver(Command{ID: uuid.NewString()})
			return p.commandJournal.Session() == ""
		})
		need := uuid.NewString()
		start := time.Now()
		if res := deliver(Command{ID: need}); res == nil || res.Status != "completed" {
			t.Fatalf("answered %+v", res)
		}
		if waited := time.Since(start); waited >= p.commandJournal.store.wait {
			t.Fatalf("waited %v for a disk known to be stuck", waited)
		}
		must := uuid.NewString()
		done := make(chan struct{})
		p.background(func() {
			defer close(done)
			p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: must, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}))
		})
		time.Sleep(p.commandJournal.store.wait + 200*time.Millisecond)
		p.wantRuns(t, must, 0)
		release()
		<-done
		p.wantRuns(t, must, 1)
		p.wantRuns(t, need, 1)
		awaitCond(t, "both records", func() bool {
			_, a := p.store.Lookup(must)
			b, ok := p.store.Lookup(need)
			return a && ok && b.State != cmdstore.StateAccepted
		})
	})
}

// The commands of a heartbeat wait side by side: the last one is not held back
// for longer than the first one may wait.
func TestBatchIsHeldBackForOneWaitOnly(t *testing.T) {
	p, api := startConnected(t, websocket.CommandReconcileCapability)
	p.commandJournal.store.setWait(time.Second)
	session := p.commandJournal.Session()
	p.stall(t)
	ids := newIDs(10)
	cmds := make([]Command, len(ids))
	for i, id := range ids {
		cmds[i] = Command{ID: id, Type: deliveryTestType, session: session}
	}
	start := time.Now()
	p.takePolled(cmds)
	if waited := time.Since(start); waited > 4*time.Second {
		t.Fatalf("ten commands took %v, one may take 1 s", waited)
	}
	awaitCond(t, "the answers", func() bool { return refusals(api, ids) == len(ids) })
}

// A command that ran under a session without a record makes the store unfit to
// answer for that session: the delivery can have been handed over by an API
// process that asks although the welcome came from one that does not. So when the
// store is trusted again it goes by a new session, and its lineage has forgotten
// the old.
func TestSessionWithAnUnrecordedRunIsNeverNamedAgain(t *testing.T) {
	for name, breakStore := range map[string]func(p *intakeAgentProcess){
		"the write fails": func(p *intakeAgentProcess) { p.store.hook(storeFull, nil) },
		"it fails after the command has run": func(p *intakeAgentProcess) {
			p.commandJournal.store.wait = 50 * time.Millisecond
			p.store.hook(func(call, id string) error {
				if call == "Intake" {
					time.Sleep(200 * time.Millisecond)
				}
				return storeFull(call, id)
			}, nil)
		},
	} {
		t.Run(name, func(t *testing.T) {
			p, _ := startConnected(t)
			guard := p.commandJournal.store
			guard.resumeAfter = 50 * time.Millisecond
			before := p.store.Identity()
			breakStore(p)
			ran := uuid.NewString()
			p.handOverWithoutOffer(ran, before.SessionID)
			p.awaitOver(t, ran)
			p.wantRuns(t, ran, 1)
			guard.lates.Wait()
			<-guard.behind.Flushed()
			guard.patient()
			p.recovers(t)
			kept := uuid.NewString()
			p.HandleCommand(websocket.Command{ID: kept, Type: deliveryTestType, AgentSession: p.commandJournal.Session()})
			after := p.store.Identity()
			if after.SessionID == before.SessionID || after.StoreID == before.StoreID || slices.Contains(after.Lineage, before.SessionID) {
				t.Fatalf("identity %+v still answers for %s", after, before.SessionID)
			}
			p.wantState(t, kept, cmdstore.StateFinished)
		})
	}
}

// The session comes back only after a time without failures: that time doubles
// with each relapse, up to a bound, and is short again after a long good period.
func TestFlappingDiskCostsFewerAndFewerReconnects(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), nil)
	guard := p.commandJournal.store
	guard.resumeAfter, guard.resumeMax = 10*time.Minute, 35*time.Minute
	var changes atomic.Int32
	guard.onSession = func() { changes.Add(1) }
	full := fmt.Errorf("%w: full", cmdstore.ErrNotDurable)
	fail := func() { guard.noteIntake(cmdstore.NotDurable, full) }
	record := func() bool {
		guard.noteIntake(cmdstore.Run, nil)
		p.awaitTry(t)
		return guard.Session() != ""
	}
	age := func(d time.Duration) { // time passes
		guard.mu.Lock()
		defer guard.mu.Unlock()
		guard.failedAt, guard.trustedAt = guard.failedAt.Add(-d), guard.trustedAt.Add(-d)
	}
	for i, pause := range []time.Duration{10, 20, 35, 35} {
		pause *= time.Minute
		fail()
		age(pause - 5*time.Minute)
		if record() {
			t.Fatalf("relapse %d: trusted before %v had passed", i, pause)
		}
		age(5 * time.Minute)
		if !record() {
			t.Fatalf("relapse %d: not trusted after %v", i, pause)
		}
	}
	if n := changes.Load(); n != 12 { // it is withdrawn, replaced, and named
		t.Fatalf("%d session changes, want 12", n)
	}
	age(35 * time.Minute) // a long good period
	fail()
	age(10 * time.Minute)
	if !record() {
		t.Fatal("the pause did not start over")
	}
}

// What ends while the disk is stuck is recorded once it answers, and in turn:
// nobody makes a worker wait for that.
func TestEndsDuringAStallAreRecordedAfterIt(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 403).URL, t.TempDir(), nil)
	ids := newIDs(3)
	for _, id := range ids {
		if _, _, err := p.store.Intake(id, deliveryTestType, ""); err != nil {
			t.Fatal(err)
		}
	}
	guard := p.commandJournal.store
	guard.wait = 3 * time.Second
	release := p.stall(t)
	guard.finish(ids[0]) // finds out
	start := time.Now()
	guard.finish(ids[1])
	guard.finish(ids[2])
	if waited := time.Since(start); waited >= guard.wait {
		t.Fatalf("waited %v for a disk known to be stuck", waited)
	}
	release()
	<-guard.behind.Flushed()
	for _, id := range ids[1:] {
		p.wantState(t, id, cmdstore.StateFinished)
	}
}

// serverSessionPattern is UUID_RE in the API's commandDeliveryRecord.ts: a
// header that does not match it counts as none.
var serverSessionPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// What a real store names on the upgrade is what the server takes, and what its
// hello will say. (The names of the header and the capability are compared from
// both sides through testdata/reconcile/constants.json.)
func TestSessionOnTheUpgradeIsOneTheServerTakes(t *testing.T) {
	api := newSessionLog(t, true)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the upgrade", func() bool { return len(api.seen()) == 1 })
	if got := api.seen()[0]; !serverSessionPattern.MatchString(got) || got != p.store.Identity().SessionID {
		t.Fatalf("the upgrade names %q, the store %q", got, p.store.Identity().SessionID)
	}
}
