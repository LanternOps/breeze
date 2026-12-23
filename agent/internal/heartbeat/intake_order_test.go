package heartbeat

import (
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/executor"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// Commands go to work in the order they arrived, also when an earlier one waits
// for its record and a later one need not (#14985).

// orderOf runs an agent whose commands note the order they ran in.
func orderOf(t *testing.T) (p *intakeAgentProcess, ran func() []string) {
	t.Helper()
	var mu sync.Mutex
	var order []string
	p = startIntakeProcess(t, newRestAPI(t, 200).URL, t.TempDir(), func(cmd Command) tools.CommandResult {
		mu.Lock()
		defer mu.Unlock()
		order = append(order, cmd.ID)
		return completed()
	})
	return p, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(order)
	}
}

// arrive hands the agent a command on that path and does not wait for it. With a
// session it must be recorded.
func (p *intakeAgentProcess) arrive(t *testing.T, path, id, typ, session string) {
	t.Helper()
	if path == "heartbeat" {
		p.background(func() { p.takePolled([]Command{{ID: id, Type: typ, session: session}}) })
	} else {
		p.background(func() {
			p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: typ, AgentSession: session,
				Reconcile: websocket.KnownReconcileOffer(true)}))
		})
	}
	awaitCond(t, "the command to arrive", func() bool {
		_, known := p.handled.get(id)
		return known || p.handled.waitingFor(id) > 0
	})
}

func TestLaterCommandWaitsForOneThatWaitsForItsRecord(t *testing.T) {
	for _, first := range []string{"websocket", "heartbeat"} {
		for _, second := range []string{"websocket", "heartbeat"} {
			for _, lands := range []bool{true, false} {
				name := first + " then " + second + ", the record lands"
				if !lands {
					name = first + " then " + second + ", it never does"
				}
				t.Run(name, func(t *testing.T) {
					p, ran := orderOf(t)
					guard := p.commandJournal.store
					guard.wait, guard.recordWait = 100*time.Millisecond, 10*time.Minute
					if !lands {
						guard.recordWait = 400 * time.Millisecond
					}
					session := p.commandJournal.Session()
					release := p.stall(t)
					must, need, start := uuid.NewString(), uuid.NewString(), time.Now()
					p.arrive(t, first, must, deliveryTestType, session)
					awaitCond(t, "the session to be withdrawn", func() bool { return p.commandJournal.Session() == "" })
					p.arrive(t, second, need, deliveryTestType, "")
					want := []string{must, need}
					if lands {
						time.Sleep(3 * guard.wait) // it would run by now
						if got := ran(); len(got) != 0 {
							t.Fatalf("%v ran before the first command was decided on", got)
						}
						release()
					} else {
						want = want[1:]
					}
					p.awaitOver(t, need)
					if got := ran(); !slices.Equal(got, want) {
						t.Fatalf("ran %v, want %v", got, want)
					}
					if held := time.Since(start); !lands && held > 10*time.Second {
						t.Fatalf("held back for %v by a command that may wait for 0.4 s", held)
					}
				})
			}
		}
	}
}

// What stops other work does not wait for it, and a command is held back for as
// long as the one before it may still wait, not for the sum of all before it.
func TestHowLongACommandIsHeldBack(t *testing.T) {
	p, ran := orderOf(t)
	p.executor = executor.New(nil)
	guard := p.commandJournal.store
	guard.wait, guard.recordWait = 100*time.Millisecond, 2*time.Second
	session := p.commandJournal.Session()
	p.stall(t)
	start := time.Now()
	for range 8 {
		p.arrive(t, "websocket", uuid.NewString(), deliveryTestType, session)
	}
	last := uuid.NewString()
	p.arrive(t, "websocket", last, deliveryTestType, "")
	p.within(t, hangs, "a lifecycle command", func() {
		p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: tools.CmdScriptListRunning})
	})
	if len(ran()) != 0 {
		t.Fatal("setup: nothing is held back")
	}
	p.awaitOver(t, last)
	if held := time.Since(start); held > 8*time.Second {
		t.Fatalf("held back for %v; each of the eight before it may wait for 2 s", held)
	}
}

func (o *intakeOrder) newest() <-chan struct{} {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.last
}

// Whatever becomes of a command, those behind it go on.
func TestNoCommandBlocksTheOnesBehindIt(t *testing.T) {
	p, ran := orderOf(t)
	busy, free := make(chan struct{}), make(chan struct{})
	p.pool.Submit(func() { close(busy); <-free })
	<-busy
	done := uuid.NewString()
	p.arrive(t, "websocket", done, deliveryTestType, "")
	p.arrive(t, "websocket", done, deliveryTestType, "")        // a duplicate of one that is queued
	p.arrive(t, "heartbeat", uuid.NewString(), "no such", "")   // unknown
	p.arrive(t, "heartbeat", uuid.NewString(), "no such 2", "") // and in the pool behind it
	// The answer to a duplicate is read from the disk, which can hang as well.
	answered, answer, before := uuid.NewString(), make(chan struct{}), p.order.newest()
	mustPut(t, p.resultOutbox, testResult(answered))
	p.resultOutbox.disk.Lock()
	p.background(func() {
		defer close(answer)
		p.HandleCommand(websocket.Command{ID: answered, Type: deliveryTestType})
	})
	awaitCond(t, "the duplicate", func() bool { return p.order.newest() != before })
	last := uuid.NewString()
	p.arrive(t, "websocket", last, deliveryTestType, "")
	awaitCond(t, "the last one to be in its pool", func() bool { _, ok := p.handled.get(last); return ok })
	p.resultOutbox.disk.Unlock()
	<-answer
	close(free)
	p.awaitOver(t, last)
	if got := ran(); !slices.Equal(got, []string{done, last}) {
		t.Fatalf("ran %v, want %v", got, []string{done, last})
	}
	select {
	case <-p.order.newest():
	case <-time.After(hangs):
		t.Fatal("somebody never left")
	}
}

// A duplicate whose record is made after all has to close it, which can take as
// long as a record. The next ones do not wait for that.
func TestDuplicateLetsGoBeforeItClosesItsRecord(t *testing.T) {
	p, _ := orderOf(t)
	p.commandJournal.store.patient()
	dup, later := uuid.NewString(), uuid.NewString()
	p.handled.add(dup) // ran in this process; the store dropped it in a rotation
	p.handled.end(dup, "")
	record, closing, hang := make(chan struct{}), make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { close(hang) })
	p.store.hook(func(call, id string) error {
		switch {
		case call == "Intake" && id == dup:
			<-record
		case call == "Finish" && id == dup:
			close(closing)
			<-hang
		}
		return nil
	}, nil)
	p.arrive(t, "websocket", dup, deliveryTestType, "")
	awaitCond(t, "the duplicate to wait for its record", func() bool { return p.handled.waitingFor(dup) == 1 })
	p.arrive(t, "websocket", later, deliveryTestType, "")
	close(record)
	<-closing
	awaitCond(t, "the later command to go on", func() bool { cmd, _ := p.handled.get(later); return cmd.over })
}

// Two beats that hand over their commands at once must not wait for each other:
// the order of arrival and the queue have to agree.
func TestTwoBeatsAtOnce(t *testing.T) {
	p, _ := orderOf(t)
	p.pool = workerpool.New(1, 256)
	var beats sync.WaitGroup
	var all []string
	for range 8 {
		cmds := make([]Command, 12)
		for i := range cmds {
			cmds[i] = Command{ID: uuid.NewString(), Type: deliveryTestType}
			all = append(all, cmds[i].ID)
		}
		beats.Go(func() { p.takePolled(cmds) })
	}
	beats.Wait()
	within(t, hangs, "a beat", func() { <-p.polled.Flushed() })
	p.awaitOver(t, all...)
}

// A command keeps the place of its first delivery, also when the store records it
// for a later one: schedule_reboot, cancel_reboot, and the first once more.
func TestSecondDeliveryKeepsTheCommandInItsPlace(t *testing.T) {
	var mu sync.Mutex
	var order []string
	p := startIntakeProcess(t, newRestAPI(t, 403).URL, t.TempDir(), func(cmd Command) tools.CommandResult {
		mu.Lock()
		defer mu.Unlock()
		order = append(order, cmd.ID)
		return completed()
	})
	p.commandJournal.store.patient()
	session := p.commandJournal.Session()
	schedule, cancel := testUUID(1), testUUID(2)
	hang, hit := make(chan struct{}), false
	p.store.hook(func(call, id string) error {
		mu.Lock()
		first := call == "Intake" && id == schedule && !hit
		hit = hit || first
		mu.Unlock()
		if first {
			<-hang
		}
		return nil
	}, nil)
	send := func(id string, n int) {
		p.background(func() {
			p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}))
		})
		awaitCond(t, "it to arrive", func() bool { return p.handled.waitingFor(id) == n })
		time.Sleep(20 * time.Millisecond)
	}
	send(schedule, 1)
	send(cancel, 1)
	send(schedule, 2)
	awaitCond(t, "the second copy to be recorded", func() bool { _, ok := p.store.Lookup(schedule); return ok })
	close(hang)
	p.deliveries.Wait()
	if want := []string{schedule, cancel}; !slices.Equal(order, want) {
		t.Fatalf("went to work: %v, want %v", order, want)
	}
}
