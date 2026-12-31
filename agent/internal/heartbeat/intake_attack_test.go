package heartbeat

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// Interleavings an adversarial review of #14810 used to have a command run
// twice, end without a result, or be reported as not run although it ran.

// defersResults has the results of deliveryTestType deferred, as those of a
// vendor run whose tool goes on outside the agent.
func defersResults(t *testing.T) {
	deferredResults[deliveryTestType] = func(string) bool { return true }
	t.Cleanup(func() { delete(deferredResults, deliveryTestType) })
}

// startedAndKilled takes cmd on and starts it; the agent dies before it ends.
func (p *intakeAgentProcess) startedAndKilled(t *testing.T, cmd Command) {
	t.Helper()
	if p.admit(&cmd) != admitted {
		t.Fatal("setup: not admitted")
	}
	p.executeCommand(cmd)
	p.wantRuns(t, cmd.ID, 1)
}

// interruptedOnce checks that the process after a crash reports id as
// interrupted, and does not run it for another delivery.
func (p *intakeAgentProcess) interruptedOnce(t *testing.T, id string) {
	t.Helper()
	sent := flushAll(t, p.resultOutbox)
	if len(sent) != 1 || sent[0].CommandID != id || sent[0].Error != interruptedCommandError {
		t.Fatalf("results after the restart: %+v, want one interrupted failure", sent)
	}
	p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	p.wantRuns(t, id, 0)
}

// The record of a command that landed late, or for a second delivery, is not
// closed while the command still waits for a worker: if the agent dies then, the
// next one has to report it.
func TestRecordOfAQueuedCommandStaysOpen(t *testing.T) {
	t.Run("recorded late", func(t *testing.T) {
		api := newRestAPI(t, 200)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.pool = workerpool.New(1, 4)
		_ = saturateWorker(t, p.pool) // never released: the agent dies with the command queued
		p.commandJournal.store.setWait(50 * time.Millisecond)
		release := p.stall(t)
		id := uuid.NewString()
		p.takePolled([]Command{{ID: id, Type: deliveryTestType}}) // no session: runs without a record
		release()
		awaitCond(t, "the late record", func() bool { _, ok := p.store.Lookup(id); return ok })
		p.commandJournal.store.lates.Wait()
		p.restart(t, api.URL, nil).interruptedOnce(t, id)
	})
	t.Run("recorded for a second delivery", func(t *testing.T) {
		api := newRestAPI(t, 200)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.pool = workerpool.New(1, 4)
		_ = saturateWorker(t, p.pool)
		failWrites(p)
		id := uuid.NewString()
		p.takePolled([]Command{{ID: id, Type: deliveryTestType}})
		p.store.hook(nil, nil) // the disk is back
		if res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status != "duplicate" {
			t.Fatalf("answered %+v", res)
		}
		p.restart(t, api.URL, nil).interruptedOnce(t, id)
	})
}

// The bound re-send arrives while the store does not answer. It is refused like
// any command that cannot be recorded, and so is every other copy of it.
func TestRedeliveryThatCannotBeRecordedIsRefusedForGood(t *testing.T) {
	for name, breakStore := range map[string]func(t *testing.T, p *intakeAgentProcess) (repair func()){
		"the disk hangs": func(t *testing.T, p *intakeAgentProcess) func() {
			p.commandJournal.store.setWait(50 * time.Millisecond)
			return p.stall(t)
		},
		"the disk is full": func(t *testing.T, p *intakeAgentProcess) func() {
			failWrites(p)
			return func() { p.store.hook(nil, nil) }
		},
	} {
		t.Run(name, func(t *testing.T) {
			onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
				id, request, session := uuid.NewString(), uuid.NewString(), p.commandJournal.Session()
				if _, err := p.store.Disown(id, request); err != nil {
					t.Fatal(err)
				}
				repair := breakStore(t, p)
				// Under a session or not: a re-send runs on a record or not at all.
				if other := uuid.NewString(); name == "the disk is full" {
					if _, err := p.store.Disown(other, request); err != nil {
						t.Fatal(err)
					}
					if res := deliver(Command{ID: other, RedeliveryOf: request}); res == nil || p.runs.of(other) != 0 {
						t.Fatalf("answered %+v, ran %d times", res, p.runs.of(other))
					}
				}
				resend := Command{ID: id, RedeliveryOf: request, session: session}
				wantRefusal := func(res *websocket.CommandResult) {
					t.Helper()
					if res == nil || !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
						t.Fatalf("answered %+v", res)
					}
				}
				wantRefusal(deliver(resend))
				repair()
				awaitCond(t, "the disk", func() bool { return !p.commandJournal.store.isStalled() })
				wantRefusal(deliver(resend))
				p.wantRuns(t, id, 0)
			})
		})
	}
}

// A refusal that is on its way to the server from the disk, by whatever route it
// got there, must be known to the store: else the agent could say that it never
// accepted the command, and run its re-send.
func TestStoredRefusalCannotBeDisownedAfterARestart(t *testing.T) {
	for name, refuse := range map[string]func(t *testing.T, p *intakeAgentProcess, cmd websocket.Command){
		"killed before the store heard of it": func(t *testing.T, p *intakeAgentProcess, cmd websocket.Command) {
			p.StopAcceptingCommands()
			p.store.hook(func(call, _ string) error {
				if call == "Finish" {
					return errors.New("the process died here")
				}
				return nil
			}, nil)
			p.HandleCommand(cmd)
		},
		"stopped while it was flushed": func(t *testing.T, p *intakeAgentProcess, cmd websocket.Command) {
			p.StopAcceptingCommands()
			flush := p.resultOutbox.syncFile
			p.resultOutbox.syncFile = func(f *os.File) error { p.commandJournal.CloseStore(); return flush(f) }
			p.HandleCommand(cmd)
		},
		"stored because it could not be sent": func(t *testing.T, p *intakeAgentProcess, cmd websocket.Command) {
			failWrites(p)
			p.preserveUndeliveredResult(p.HandleCommand(cmd)) // the client's OnResultWriteFailed
		},
	} {
		t.Run(name, func(t *testing.T) {
			api := newRestAPI(t, 403)
			p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
			id := uuid.NewString()
			refuse(t, p, websocket.Command{ID: id, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
			if !p.resultOutbox.has(id) {
				t.Fatal("setup: no refusal on disk")
			}
			next := p.restart(t, api.URL, nil)
			next.wantState(t, id, cmdstore.StateFinished)
			request := uuid.NewString()
			if _, err := next.store.Disown(id, request); err == nil {
				t.Fatal("the command can be disowned")
			}
			meta, _ := next.resultOutbox.lookup(id)
			next.onResultAcked(id, meta.gen)
			next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, RedeliveryOf: request, AgentSession: next.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
			next.wantRuns(t, id, 0)
		})
	}
	t.Run("in the same process", func(t *testing.T) {
		api := newRestAPI(t, 403)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		failWrites(p)
		id := uuid.NewString()
		res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
		p.store.hook(nil, nil)
		p.preserveUndeliveredResult(res)
		p.wantState(t, id, cmdstore.StateFinished)
	})
}

// The agent is about to restart for a new identity and refuses new work over the
// websocket, while the heartbeat's delivery of the same command is taken on.
func TestCommandIsNotRefusedOnOnePathAndRunOnTheOther(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	until := identitySyncNow().Add(time.Hour)
	p.identitySync.intakePausedUntil.Store(&until)
	check := func(id string, refused websocket.CommandResult) {
		t.Helper()
		p.drainPool(t)
		switch ran := p.runs.of(id); {
		case refused.Error == identityRestartRefusal && ran != 0:
			t.Fatal("refused over the websocket, and run")
		case refused.Error != identityRestartRefusal && ran != 1:
			t.Fatalf("neither refused nor run (%d times): %+v", ran, refused)
		}
	}
	deliver := func(id string) websocket.CommandResult {
		return p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: p.store.Identity().SessionID, Reconcile: websocket.KnownReconcileOffer(true)})
	}
	// Right when the other delivery has been recorded.
	for range 50 {
		id, answer := uuid.NewString(), make(chan websocket.CommandResult, 1)
		var once atomic.Bool
		p.store.hook(nil, func(call, got string) {
			if call == "Intake" && got == id && once.CompareAndSwap(false, true) {
				p.background(func() { answer <- deliver(id) })
			}
		})
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: p.store.Identity().SessionID}})
		check(id, <-answer)
	}
	p.store.hook(nil, nil)
	// And at any other moment.
	for i := range 100 {
		id, answer := uuid.NewString(), make(chan websocket.CommandResult, 1)
		p.background(func() {
			time.Sleep(time.Duration(i%15) * time.Millisecond)
			answer <- deliver(id)
		})
		p.takePolled([]Command{{ID: id, Type: deliveryTestType, session: p.store.Identity().SessionID}})
		check(id, <-answer)
	}
}

// An agent that cannot open the store at its start still reports what the
// previous one was running, as it did before there was one.
func TestStartWithoutTheStoreReportsInterruptedCommands(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	id := uuid.NewString()
	p.startedAndKilled(t, Command{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()})
	p.commandJournal.CloseStore()
	// Not a directory: the store cannot be opened.
	commands := filepath.Join(p.root, "commands")
	if err := os.Rename(commands, commands+".elsewhere"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(commands, nil, 0600); err != nil {
		t.Fatal(err)
	}

	runs := &executions{}
	countRuns(t, runs)
	h := newDeliveryHeartbeat(t, api.URL, p.resultOutbox.dir, nil)
	h.resultOutbox = outboxOf(p.resultOutbox.dir, intakeAgent)
	h.commandJournal = openCommandJournal(h.resultOutbox)
	if h.commandJournal.store != nil {
		t.Fatal("setup: the store is open")
	}
	h.recoverCommands()
	sent := flushAll(t, h.resultOutbox)
	if len(sent) != 1 || sent[0].Error != interruptedCommandError {
		t.Fatalf("sent %+v, want the interrupted failure", sent)
	}
	h.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
	if runs.of(id) != 0 {
		t.Fatal("ran again")
	}
}

// A command that ran without a record, and whose journal file could not be
// resolved at the start, does not run again.
func TestCommandOfALeftoverJournalFileDoesNotRunAgain(t *testing.T) {
	leaveFile := func(t *testing.T, api *restAPI) (*intakeAgentProcess, string) {
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		failWrites(p)
		id := uuid.NewString()
		p.startedAndKilled(t, Command{ID: id, Type: deliveryTestType}) // the session was withdrawn before
		p.wantUnlisted(t, id)
		p.store.hook(nil, nil)
		return p, id
	}
	t.Run("its result is deferred", func(t *testing.T) {
		api := newRestAPI(t, 403)
		p, id := leaveFile(t, api)
		defersResults(t)
		next := p.restart(t, api.URL, nil)
		if res := next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: next.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)}); res.Status != "duplicate" {
			t.Fatalf("answered %+v; the run goes on, and reports itself", res)
		}
		next.wantRuns(t, id, 0)
	})
	t.Run("the outbox could not be written", func(t *testing.T) {
		api := newRestAPI(t, 403)
		p, id := leaveFile(t, api)
		p.commandJournal.CloseStore()
		runs := &executions{}
		countRuns(t, runs)
		h := newDeliveryHeartbeat(t, api.URL, p.resultOutbox.dir, nil)
		h.resultOutbox = outboxOf(p.resultOutbox.dir, intakeAgent)
		h.resultOutbox.faultFn = func(string) error { return errors.New("no space left on device") }
		h.commandJournal = openCommandJournal(h.resultOutbox)
		defer h.commandJournal.CloseStore()
		h.recoverCommands()
		h.resultOutbox.faultFn = nil
		h.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: h.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
		if runs.of(id) != 0 {
			t.Fatal("ran again")
		}
	})
}

// While the store does not answer, what it knows still counts: commands an
// earlier process ran do not run again and are not refused, and a late original
// of a disowned id is ignored.
func TestStalledStoreStillKnowsItsCommands(t *testing.T) {
	stalled := func(t *testing.T, p *intakeAgentProcess) (release func()) {
		t.Helper()
		p.commandJournal.store.setWait(50 * time.Millisecond)
		release = p.stall(t)
		// The first command after the disk hangs has the session withdrawn, or the
		// second, if the first gives up in the moment before the disk counts as stuck.
		awaitCond(t, "the session to be withdrawn", func() bool {
			p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
			return p.commandJournal.Session() == ""
		})
		return release
	}
	for name, prepare := range map[string]func(t *testing.T, p *intakeAgentProcess, id string){
		"acknowledged": func(t *testing.T, p *intakeAgentProcess, id string) {
			p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}))
			awaitCond(t, "the ack", func() bool { e, _ := p.store.Lookup(id); return e.State == cmdstore.StateAcked })
		},
		"still going on outside the agent": func(t *testing.T, p *intakeAgentProcess, id string) {
			defersResults(t)
			p.startedAndKilled(t, Command{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()})
		},
		"disowned": func(t *testing.T, p *intakeAgentProcess, id string) {
			if _, err := p.store.Disown(id, uuid.NewString()); err != nil {
				t.Fatal(err)
			}
		},
	} {
		for _, named := range []bool{true, false} {
			t.Run(name+map[bool]string{true: ", under a session", false: ", without one"}[named], func(t *testing.T) {
				api := newRestAPI(t, 200)
				p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
				id := uuid.NewString()
				prepare(t, p, id)
				next := p.restart(t, api.URL, nil)
				session := ""
				if named {
					session = next.commandJournal.Session()
				}
				release := stalled(t, next)
				next.within(t, hangs, "a duplicate", func() {
					if res := next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}); res.Status != "duplicate" {
						t.Errorf("answered %+v, want nothing", res)
					}
				})
				next.wantRuns(t, id, 0)
				release()
			})
		}
	}
}

// A late original must not use up the one run of its re-send, whatever the disk
// does in between.
func TestLateOriginalDuringAStallThenTheBoundRedelivery(t *testing.T) {
	for _, named := range []bool{true, false} {
		onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
			id, request, session := uuid.NewString(), uuid.NewString(), p.commandJournal.Session()
			if _, err := p.store.Disown(id, request); err != nil {
				t.Fatal(err)
			}
			p.commandJournal.store.setWait(50 * time.Millisecond)
			release := p.stall(t)
			late := Command{ID: id}
			if named {
				late.session = session
			}
			if res := deliver(late); res != nil {
				t.Fatalf("the late original was answered %+v", res)
			}
			release()
			p.commandJournal.store.patient()
			if res := deliver(Command{ID: id, RedeliveryOf: request, session: session}); res == nil || res.Status != "completed" {
				t.Fatalf("the re-send was answered %+v", res)
			}
			p.wantRuns(t, id, 1)
		})
	}
}

// A command refused because the disk hung is recorded after all once the disk
// answers. If the refusal got lost with its connection, nobody would ask about
// the command again, so by then the refusal has to be on disk.
func TestRefusalOfACommandRecordedLateIsKept(t *testing.T) {
	onEachPath(t, 403, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		p.commandJournal.store.setWait(50 * time.Millisecond)
		release := p.stall(t)
		id := uuid.NewString()
		if res := deliver(Command{ID: id, session: p.commandJournal.Session()}); res == nil || !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v", res)
		}
		release()
		awaitCond(t, "the record to be closed", func() bool { e, _ := p.store.Lookup(id); return isClosed(e) })
		next := p.restart(t, api.URL, nil)
		sent := flushAll(t, next.resultOutbox)
		if len(sent) != 1 || sent[0].CommandID != id || !strings.HasPrefix(sent[0].Error, "acceptance_not_recorded") {
			t.Fatalf("sent %+v, want the refusal", sent)
		}
		next.wantRuns(t, id, 0)
	})
}

// What an earlier process did with a command is no reason to refuse it either.
func TestStoppingAgentDoesNotRefuseWhatAnEarlierProcessDid(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	acked, going := uuid.NewString(), uuid.NewString()
	p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: acked, Type: deliveryTestType}))
	awaitCond(t, "the ack", func() bool { e, _ := p.store.Lookup(acked); return e.State == cmdstore.StateAcked })
	defersResults(t)
	p.startedAndKilled(t, Command{ID: going, Type: deliveryTestType})
	next := p.restart(t, api.URL, nil)
	next.StopAcceptingCommands()
	for _, id := range []string{acked, going} {
		if res := next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status != "duplicate" {
			t.Fatalf("answered %+v", res)
		}
	}
}

// The agent stops when a worker has just taken the command, and before it is
// known to run. It does run, so the failure that is sent for it must not be
// stored as its result.
func TestStopRightAfterAWorkerTookTheCommand(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.stopChan = make(chan struct{})
	p.commandJournal.disk.Lock() // the worker waits here, about to start the command
	id := uuid.NewString()
	answer := make(chan websocket.CommandResult, 1)
	p.background(func() { answer <- p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}) })
	awaitCond(t, "a worker to take the command", func() bool { n, _ := p.inFlightCommandStats(time.Now()); return n == 1 })
	close(p.stopChan)
	if res := <-answer; res.Error != shuttingDownError {
		t.Fatalf("answered %+v", res)
	}
	if p.resultOutbox.has(id) {
		t.Fatal("stored as the result of a command that runs")
	}
	p.wantState(t, id, cmdstore.StateAccepted) // for the next start to report, if need be
	p.commandJournal.disk.Unlock()
	awaitCond(t, "the command to run", func() bool { return p.runs.of(id) == 1 })
	awaitCond(t, "the worker to be done", func() bool { n, _ := p.inFlightCommandStats(time.Now()); return n == 0 })
}

// A command that ran to its end while the store recorded nothing is recorded for
// a later delivery. It is over, so a restart must not report it as interrupted.
func TestRecordMadeAfterTheCommandEndedIsClosed(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		p.store.hook(func(call, _ string) error { return cmdstore.ErrNotDurable }, nil)
		id := uuid.NewString()
		deliver(Command{ID: id})
		p.wantRuns(t, id, 1)
		waitForEmptyOutbox(t, p.resultOutbox) // acknowledged
		<-p.commandJournal.cleaner.Flushed()
		p.store.hook(nil, nil)
		deliver(Command{ID: id})
		p.wantRuns(t, id, 1)
		p.wantClosed(t, id)
	})
}

// --- second round ---

// A refusal that could neither be stored nor sent is remembered: a record made
// for the command later must not be closed without a word.
func TestRefusalThatCouldNotBeStoredIsNotForgotten(t *testing.T) {
	diskFull := func(p *intakeAgentProcess, full bool) {
		p.resultOutbox.lockDisk()
		defer p.resultOutbox.disk.Unlock()
		p.resultOutbox.faultFn = nil
		if full {
			p.resultOutbox.faultFn = func(string) error { return errors.New("no space left on device") }
		}
	}
	t.Run("the record lands late", func(t *testing.T) {
		api := newRestAPI(t, 403)
		p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
		p.pool.StopAccepting() // as a full pool
		p.commandJournal.store.setWait(50 * time.Millisecond)
		release := p.stall(t)
		diskFull(p, true)
		id := uuid.NewString()
		res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}) // no session
		p.preserveUndeliveredResult(res)                                          // nor can it be sent
		release()
		awaitCond(t, "the late record", func() bool { _, ok := p.store.Lookup(id); return ok })
		p.commandJournal.store.lates.Wait()
		diskFull(p, false)
		next := p.restart(t, api.URL, nil)
		if sent := flushAll(t, next.resultOutbox); len(sent) != 1 || sent[0].Status != "failed" {
			t.Fatalf("sent %+v, want one failure", sent)
		}
		next.wantRuns(t, id, 0)
	})
	t.Run("the server sends it again", func(t *testing.T) {
		onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
			id, request, session := uuid.NewString(), uuid.NewString(), p.commandJournal.Session()
			until := identitySyncNow().Add(time.Hour)
			p.identitySync.intakePausedUntil.Store(&until)
			diskFull(p, true)
			p.preserveUndeliveredResult(p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}))
			diskFull(p, false)
			p.identitySync.intakePausedUntil.Store(nil) // the restart failed; the agent takes work again
			if _, err := p.store.Disown(id, request); err != nil {
				t.Fatal(err)
			}
			if res := deliver(Command{ID: id, RedeliveryOf: request, session: session}); res == nil || res.Error != identityRestartRefusal {
				t.Fatalf("the re-send was answered %+v, want the refusal", res)
			}
			p.wantRuns(t, id, 0)
		})
	})
}

// The process that had the store as this one started is gone a little later.
// What it was running is reported then, not at the next start.
func TestInterruptedCommandsOfALatePredecessorAreReported(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	id := uuid.NewString()
	p.startedAndKilled(t, Command{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()})
	h := newDeliveryHeartbeat(t, api.URL, p.resultOutbox.dir, nil)
	h.resultOutbox = outboxOf(p.resultOutbox.dir, intakeAgent)
	h.commandJournal = openCommandJournal(h.resultOutbox)
	if !h.commandJournal.inUse.Load() {
		t.Fatal("setup: the store is not in use")
	}
	h.stopChan = make(chan struct{})
	t.Cleanup(func() { close(h.stopChan) })
	prev := predecessorTick
	predecessorTick = 20 * time.Millisecond
	h.recoverCommands()
	predecessorTick = prev
	time.Sleep(100 * time.Millisecond) // it has looked a few times
	if left := jsonFilesIn(t, h.resultOutbox.dir); len(left) != 0 {
		t.Fatalf("%v reported while the other process lives", left)
	}
	// This process runs a command of its own meanwhile.
	own := Command{ID: uuid.NewString(), Type: deliveryTestType}
	h.commandJournal.Begin(own)

	// The other process finishes one command, starts another, and is gone.
	finished, started := uuid.NewString(), uuid.NewString()
	p.startedAndKilled(t, Command{ID: finished, Type: deliveryTestType})
	mustPut(t, p.resultOutbox, testResult(finished))
	p.startedAndKilled(t, Command{ID: started, Type: deliveryTestType})
	p.commandJournal.CloseStore()
	awaitCond(t, "the agent to see that the other process is gone", func() bool { return h.resultOutbox.has(started) })
	awaitCond(t, "its files to be dealt with", func() bool { return len(jsonFilesIn(t, commandJournalDir(h.resultOutbox.dir))) == 1 })
	sent := map[string]string{}
	for _, r := range flushAll(t, h.resultOutbox) {
		sent[r.CommandID] = r.Status + " " + r.Error
	}
	if len(sent) != 3 || sent[id] != "failed "+interruptedCommandError || sent[started] != "failed "+interruptedCommandError || sent[finished] != "completed " {
		t.Fatalf("sent %v, want what the predecessor stored, and the rest as interrupted", sent)
	}
	for _, id := range []string{id, started, finished} {
		if res := h.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status == "duplicate" {
			t.Fatalf("a second delivery was answered %+v, want the stored result", res)
		}
		p.wantRuns(t, id, 1) // by the predecessor
	}
	if !h.commandJournal.Running(own.ID) || len(jsonFilesIn(t, commandJournalDir(h.resultOutbox.dir))) != 1 {
		t.Fatal("the process gave up the record of a command it runs itself")
	}
}

// A second delivery of a refused command has its refusal stored. That waits for
// the outbox's disk, and must not hold up the commands of later heartbeats.
func TestDuplicateOfARefusedCommandDoesNotHoldUpTheIntakeQueue(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	refused := uuid.NewString()
	failWrites(p)
	p.HandleCommand(websocket.Command{ID: refused, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	p.store.hook(nil, nil)
	release, stored := stallDisk(t, p.resultOutbox, uuid.NewString())
	later := uuid.NewString()
	// Held up, each of the two beats would take polledIntakeWait.
	p.within(t, 2*polledIntakeWait, "the heartbeat", func() {
		p.takePolled([]Command{{ID: refused, Type: deliveryTestType}})
		p.takePolled([]Command{{ID: later, Type: deliveryTestType}})
	})
	awaitCond(t, "the later command", func() bool { return p.runs.of(later) == 1 })
	release()
	<-stored
	p.drainPool(t)
	awaitCond(t, "the refusal to be stored", func() bool { return p.resultOutbox.has(refused) })
	p.wantRuns(t, refused, 0)
}

// A stopping agent refuses the bound re-send. The next process must not run a
// second copy of it: the server has the refusal.
func TestRefusedRedeliveryIsNotRunByTheNextProcess(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	id, request := uuid.NewString(), uuid.NewString()
	if _, err := p.store.Disown(id, request); err != nil {
		t.Fatal(err)
	}
	p.StopAcceptingCommands()
	resend := websocket.Command{ID: id, Type: deliveryTestType, RedeliveryOf: request, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)}
	if res := p.HandleCommand(resend); res.Error != shuttingDownError {
		t.Fatalf("answered %+v", res)
	}
	meta, _ := p.resultOutbox.lookup(id)
	p.onResultAcked(id, meta.gen)
	next := p.restart(t, api.URL, nil)
	next.HandleCommand(resend)
	next.wantRuns(t, id, 0)
}

// The record can land right after its delivery has given up on it, before the
// command is known to be taken on. It is queued then, so its record has to stay
// open.
func TestRecordThatLandsAsItsDeliveryGivesUp(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.setWait(20 * time.Millisecond)
	release := p.stall(t)
	cmd := Command{ID: uuid.NewString(), Type: deliveryTestType}
	p.resultOutbox.mu.Lock() // the delivery is held here: it looks for a stored result next
	decision := make(chan admission, 1)
	p.background(func() { decision <- p.admit(&cmd) })
	awaitCond(t, "the delivery to give up", p.commandJournal.store.isStalled)
	release()
	awaitCond(t, "the record", func() bool { _, ok := p.store.Lookup(cmd.ID); return ok })
	time.Sleep(50 * time.Millisecond)
	p.resultOutbox.mu.Unlock()
	if got := <-decision; got != admitted {
		t.Fatalf("%v, want admitted", got)
	}
	p.commandJournal.store.lates.Wait()
	p.wantState(t, cmd.ID, cmdstore.StateAccepted)
}

// A command of this process can end while the files of the late predecessor are
// gone through: it is no longer running, and its file is still there. A backup
// that has answered "started" goes on, so no failure may be reported for it.
func TestOwnCommandEndingDuringThePredecessorsRecoveryIsNotReported(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:0", filepath.Join(t.TempDir(), resultOutboxDirName), nil)
	h.resultOutbox = outboxOf(h.resultOutbox.dir, intakeAgent)
	j := newCommandJournal(commandJournalDir(h.resultOutbox.dir))
	theirs, own := uuid.NewString(), uuid.NewString()
	newCommandJournal(j.dir).Begin(Command{ID: theirs, Type: deliveryTestType})
	j.Begin(Command{ID: own, Type: tools.CmdBackupRun})

	j.mu.Lock()
	ended := j.endLocked(own) // the first half of End
	j.mu.Unlock()
	if !j.RecoverFromPredecessor(h.resultOutbox) {
		t.Fatal("setup: the store counts as in use")
	}
	j.clear(own, ended) // the second

	if h.resultOutbox.has(own) || !h.resultOutbox.has(theirs) {
		t.Fatalf("own command reported: %v, the predecessor's: %v", h.resultOutbox.has(own), h.resultOutbox.has(theirs))
	}
	if left := jsonFilesIn(t, j.dir); len(left) != 0 {
		t.Fatalf("files left: %v", left)
	}
}

// errorSeen is an error that calls seen when its text is asked for.
type errorSeen struct{ seen func() }

func (e errorSeen) Error() string { e.seen(); return "no space left on device" }
func (e errorSeen) Unwrap() error { return cmdstore.ErrNotDurable }

// Two copies of a command arrive under a session. The store cannot record the
// first, which is refused, and records the second. Nobody runs the command, so
// the refusal has to close that record, also if the second copy comes while the
// first is still being refused. Left open, the store would say of a refused
// command that it is running.
func TestRecordOfASecondCopyIsClosedWhileTheFirstIsRefused(t *testing.T) {
	p := startIntakeProcess(t, newRestAPI(t, 403).URL, t.TempDir(), nil)
	session, id := p.commandJournal.Session(), uuid.NewString()
	refusing, goOn := make(chan struct{}), make(chan struct{})
	var once sync.Once
	full := errorSeen{seen: func() {
		if _, known := p.handled.get(id); known { // the refusal is under way
			once.Do(func() { close(refusing); <-goOn })
		}
	}}
	first := true
	p.store.hook(func(call, _ string) error {
		if call == "Intake" && first {
			first = false
			return full
		}
		return nil
	}, nil)

	cmd := websocket.Command{ID: id, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}
	answered := make(chan websocket.CommandResult, 1)
	p.background(func() { answered <- p.HandleCommand(cmd) })
	<-refusing
	second := p.HandleCommand(cmd)
	close(goOn)
	if res := <-answered; !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
		t.Fatalf("the first copy was answered %+v", res)
	}
	if second.Status == "completed" {
		t.Fatalf("the second copy was answered %+v", second)
	}
	awaitCond(t, "the refusal to be stored and the record closed", func() bool {
		e, ok := p.store.Lookup(id)
		return p.resultOutbox.has(id) && ok && e.State == cmdstore.StateFinished
	})
	p.wantRuns(t, id, 0)
}
