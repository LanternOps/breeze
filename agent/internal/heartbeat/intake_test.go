package heartbeat

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// onEachPath runs test once per path, each time on a new agent and disk.
func onEachPath(t *testing.T, restStatus int, run func(Command) tools.CommandResult,
	test func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult)) {
	for _, path := range intakePaths {
		t.Run(path.name, func(t *testing.T) {
			api := newRestAPI(t, restStatus)
			p := startIntakeProcess(t, api.URL, t.TempDir(), run)
			test(t, p, api, func(cmd Command) *websocket.CommandResult {
				t.Helper()
				if cmd.Type == "" {
					cmd.Type = deliveryTestType
				}
				return path.deliver(t, p, api, cmd)
			})
		})
	}
}

func TestUnknownIdAcceptedDurablyThenRun(t *testing.T) {
	for _, path := range intakePaths {
		t.Run(path.name, func(t *testing.T) {
			api, root, id := newRestAPI(t, 403), t.TempDir(), uuid.NewString()
			recorded := false
			p := startIntakeProcess(t, api.URL, root, func(Command) tools.CommandResult {
				recorded = acceptedOnDisk(t, root, id)
				return completed()
			})
			if res := path.deliver(t, p, api, Command{ID: id, Type: deliveryTestType}); res == nil || res.Status != "completed" {
				t.Fatalf("answer %+v", res)
			}
			if !recorded {
				t.Fatal("the command ran before its acceptance was on disk")
			}
			p.wantRuns(t, id, 1)
			p.wantState(t, id, cmdstore.StateFinished) // and its result is on disk: nobody has acknowledged it
			if !p.resultOutbox.has(id) {
				t.Fatal("no stored result")
			}
		})
	}
}

func TestFinishedUnackedIdReplaysResultNotRun(t *testing.T) {
	onEachPath(t, 403, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		id := uuid.NewString()
		deliver(Command{ID: id})
		again := func() {
			t.Helper()
			if res := deliver(Command{ID: id}); res == nil || res.Status != "completed" || res.Stdout != "done" {
				t.Fatalf("second delivery answered %+v, want the stored result", res)
			}
			p.wantRuns(t, id, 1)
		}
		again()
		p.handled = handledCommands{} // the store alone knows it, as after a restart
		again()
	})
}

func TestAckedIdAnswersDuplicateNotRun(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		id := uuid.NewString()
		deliver(Command{ID: id})
		// REST took the result, on the websocket path a moment later.
		awaitCond(t, "the acknowledgement to be recorded", func() bool {
			e, _ := p.store.Lookup(id)
			return e.State == cmdstore.StateAcked
		})
		p.handled = handledCommands{}
		if res := deliver(Command{ID: id}); res != nil {
			t.Fatalf("a delivery after the acknowledgement was answered %+v", res)
		}
		p.wantRuns(t, id, 1)
	})
}

func TestAcceptedIdAnswersDuplicateNotRun(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		id := uuid.NewString()
		if _, _, err := p.store.Intake(id, deliveryTestType, ""); err != nil { // queued by another delivery
			t.Fatal(err)
		}
		if res := deliver(Command{ID: id}); res != nil {
			t.Fatalf("answered %+v for a command another delivery runs", res)
		}
		p.wantRuns(t, id, 0)
		p.wantState(t, id, cmdstore.StateAccepted)
	})
}

func TestDisownedIdRunsOnlyForBoundRedelivery(t *testing.T) {
	onEachPath(t, 403, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		id, request := uuid.NewString(), uuid.NewString()
		if _, err := p.store.Disown(id, request); err != nil {
			t.Fatal(err)
		}
		// A late original first: it must not use up the re-send's one run.
		if res := deliver(Command{ID: id}); res != nil {
			t.Fatalf("a late original was answered %+v", res)
		}
		if res := deliver(Command{ID: id, RedeliveryOf: strings.ToUpper(request)}); res == nil || res.Status != "completed" {
			t.Fatalf("the bound re-send was answered %+v", res)
		}
		p.wantRuns(t, id, 1)
		deliver(Command{ID: id, RedeliveryOf: request})
		deliver(Command{ID: id})
		p.wantRuns(t, id, 1)
	})
}

func TestDisownedIdIgnoredForOtherRequestOrPlainDelivery(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		id, unlisted := uuid.NewString(), uuid.NewString()
		if _, err := p.store.Disown(id, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		for i, cmd := range []Command{
			{ID: id},
			{ID: id, RedeliveryOf: uuid.NewString()},
			{ID: unlisted, RedeliveryOf: uuid.NewString()}, // spec §5.2: no disowned line, no run
			{ID: "mon-1", RedeliveryOf: uuid.NewString()},
		} {
			if res := deliver(cmd); res != nil {
				t.Fatalf("%+v was answered %+v; a result would end the command before its re-send", cmd, res)
			}
			p.wantRuns(t, cmd.ID, 0)
			if n := p.ignoredCommands.Load(); n != uint64(i+1) {
				t.Fatalf("ignored counter = %d after %d", n, i+1)
			}
		}
		p.wantState(t, id, cmdstore.StateDisowned)
		p.wantUnlisted(t, unlisted)
		if left := jsonFilesIn(t, p.resultOutbox.dir); len(left) != 0 {
			t.Fatalf("stored %v", left)
		}
	})
}

func TestTypeMismatchForKnownIdIsNotRun(t *testing.T) {
	onEachPath(t, 403, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		id := uuid.NewString()
		if _, _, err := p.store.Intake(id, "reboot", ""); err != nil {
			t.Fatal(err)
		}
		mustPut(t, p.resultOutbox, testResult(id))
		if _, err := p.store.Finish(id); err != nil {
			t.Fatal(err)
		}
		if res := deliver(Command{ID: id}); res != nil {
			t.Fatalf("answered %+v, the result of another command", res)
		}
		p.wantRuns(t, id, 0)
	})
}

// failWrites makes the store refuse new commands as a full disk does.
func failWrites(p *intakeAgentProcess) {
	p.store.hook(func(call, _ string) error {
		if call == "Intake" {
			return fmt.Errorf("%w: no space left on device", cmdstore.ErrNotDurable)
		}
		return nil
	}, nil)
}

func TestNotDurableAnswersAcceptanceNotRecordedAndDoesNotRun(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, api *restAPI, deliver func(Command) *websocket.CommandResult) {
		session := p.commandJournal.Session()
		if session == "" {
			t.Fatal("setup: no session")
		}
		failWrites(p)
		id := uuid.NewString()
		res := deliver(Command{ID: id, session: session})
		if res == nil || res.Status != "failed" || res.ExitCode == 0 || !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v", res)
		}
		p.wantRuns(t, id, 0)
	})
}

// A refused command stays refused, also for the re-send bound to the agent's
// answer about it: the refusal may still be on its way to the server.
func TestRefusedCommandStaysRefused(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		id, request, session := uuid.NewString(), uuid.NewString(), p.commandJournal.Session()
		failWrites(p)
		deliver(Command{ID: id, session: session})
		p.store.hook(nil, nil)
		if _, err := p.store.Disown(id, request); err != nil {
			t.Fatal(err)
		}
		if res := deliver(Command{ID: id, RedeliveryOf: request, session: session}); res == nil || !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v, want the refusal again", res)
		}
		// Once more; over REST the server has acknowledged the refusal by now.
		if res := deliver(Command{ID: id, session: session}); res != nil && !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v", res)
		}
		p.wantRuns(t, id, 0)
		awaitCond(t, "the record to be closed", func() bool { return len(p.store.Unfinished()) == 0 })

		// A refusal in the outbox is the answer too.
		id = uuid.NewString()
		mustPut(t, p.resultOutbox, websocket.CommandResult{CommandID: id, Status: "failed", Error: "refused"})
		if _, err := p.store.Disown(id, request); err != nil {
			t.Fatal(err)
		}
		if res := deliver(Command{ID: id, RedeliveryOf: request, session: session}); res == nil || res.Error != "refused" {
			t.Fatalf("answered %+v, want the stored refusal", res)
		}
		p.wantRuns(t, id, 0)
	})
}

// A delivery the server was told no session for is never asked about, so a store
// that cannot record it changes nothing: it runs once, as before there was one.
func TestDeliveryWithoutASessionRunsWhenItCannotBeRecorded(t *testing.T) {
	onEachPath(t, 403, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		failWrites(p)
		id := uuid.NewString()
		if res := deliver(Command{ID: id}); res == nil || res.Status != "completed" {
			t.Fatalf("answered %+v", res)
		}
		p.wantRuns(t, id, 1)
		if again := deliver(Command{ID: id}); again == nil || again.Status != "completed" {
			t.Fatalf("second delivery answered %+v, want the stored result", again)
		}
		// Nor does it run again once the store works: it is not listed there, but
		// this process remembers it.
		ackOnSocket(p.resultOutbox, id)
		p.store.hook(nil, nil)
		if again := deliver(Command{ID: id}); again != nil {
			t.Fatalf("answered %+v", again)
		}
		p.wantRuns(t, id, 1)
		p.wantState(t, id, cmdstore.StateFinished)
	})
}

// A command that ran without a record and is stored must not run in the next
// process either.
func TestStoredResultKeepsAnUnlistedCommandFromRunning(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	id := uuid.NewString()
	mustPut(t, p.resultOutbox, testResult(id)) // of an older release
	p = p.restart(t, api.URL, nil)
	p.wantState(t, id, cmdstore.StateFinished)
	res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	if res.Status != "completed" {
		t.Fatalf("answered %+v, want the stored result", res)
	}
	p.wantRuns(t, id, 0)
	p.wantState(t, id, cmdstore.StateFinished)
}

func TestEphemeralAndDesktopBypassTypesNeverTouchStore(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		p.store.hook(func(call, id string) error { t.Errorf("%s(%s) reached the store", call, id); return nil }, nil)
		size := func() int64 {
			logs, _ := filepath.Glob(filepath.Join(p.root, "commands", "accept-*.log"))
			info, err := os.Stat(logs[0])
			if err != nil {
				t.Fatal(err)
			}
			return info.Size()
		}
		before := size()
		for _, typ := range []string{
			tools.CmdTerminalStart, tools.CmdTerminalData, tools.CmdTerminalResize, tools.CmdTerminalStop,
			tools.CmdStartDesktop, tools.CmdStopDesktop, tools.CmdDesktopStreamStart, tools.CmdDesktopStreamStop,
			tools.CmdDesktopInput, tools.CmdDesktopConfig, tools.CmdTunnelOpen, tools.CmdTunnelData, tools.CmdTunnelClose,
			tools.CmdHttpRequest,
		} {
			cmd := Command{ID: uuid.NewString(), Type: typ, session: p.commandJournal.Session()}
			if got := p.admit(&cmd); got != admitted || cmd.admitted {
				t.Fatalf("%s: %v, %+v", typ, got, cmd)
			}
		}
		// And desktop_stream_stop keeps running again under the same id: the
		// server sends it until it reports the stream gone.
		prev := handlerRegistry[tools.CmdDesktopStreamStop]
		handlerRegistry[tools.CmdDesktopStreamStop] = func(_ *Heartbeat, cmd Command) tools.CommandResult {
			p.runs.add(cmd.ID)
			return completed()
		}
		defer func() { handlerRegistry[tools.CmdDesktopStreamStop] = prev }()
		id := uuid.NewString()
		for range 3 {
			deliver(Command{ID: id, Type: tools.CmdDesktopStreamStop})
		}
		p.wantRuns(t, id, 3)
		if size() != before {
			t.Fatal("the store's log grew")
		}
	})
}

func TestNonUUIDNeverTouchesStore(t *testing.T) {
	onEachPath(t, 200, nil, func(t *testing.T, p *intakeAgentProcess, _ *restAPI, deliver func(Command) *websocket.CommandResult) {
		p.store.hook(func(call, id string) error { t.Errorf("%s(%s) reached the store", call, id); return nil }, nil)
		bare := uuid.NewString()
		for _, id := range []string{"mon-1", "snmp-" + uuid.NewString(), "dev-push-1",
			// uuid.Parse reads these too. The server sends none of them, and the
			// store takes none, so they are ordinary rowless ids.
			"{" + bare + "}", strings.ReplaceAll(bare, "-", ""), "urn:uuid:" + bare} {
			cmd := Command{ID: id, Type: deliveryTestType, session: p.commandJournal.Session()}
			if journalable(cmd) {
				t.Fatalf("%s is taken for a server-tracked id", id)
			}
			deliver(cmd)
			deliver(cmd)
			p.wantRuns(t, id, 1) // deduplicated in memory as before
		}
	})
}

// A type the store refuses to hold runs only where no record is needed.
func TestTypeTheStoreCannotHold(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	long := strings.Repeat("x", 300)
	announced := p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: long, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	if !strings.HasPrefix(announced.Error, "acceptance_not_recorded") {
		t.Fatalf("answered %+v", announced)
	}
	if p.commandJournal.Session() == "" {
		t.Fatal("one malformed command made the agent withdraw its session")
	}
	if res := p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: long}); !strings.HasPrefix(res.Error, "unknown command type") {
		t.Fatalf("answered %+v", res)
	}
}

func TestAdmitWithoutAStore(t *testing.T) {
	h := &Heartbeat{}
	id := uuid.NewString()
	first, second := Command{ID: id, Type: deliveryTestType}, Command{ID: id, Type: deliveryTestType}
	if got := h.admit(&first); got != admitted {
		t.Fatalf("first delivery: %v, %+v", got, first)
	}
	if got := h.admit(&second); got != duplicate {
		t.Fatalf("second delivery: %v", got)
	}
	resend := Command{ID: uuid.NewString(), Type: deliveryTestType, RedeliveryOf: uuid.NewString()}
	if got := h.admit(&resend); got != ignored {
		t.Fatalf("a re-send nothing can vouch for: %v", got)
	}
}

func TestHandledIDsAreBounded(t *testing.T) {
	var c handledCommands
	if !c.add("RUNNING") || c.add("running") {
		t.Fatal("ids are not compared without their letter case")
	}
	for i := range maxHandled + 10 {
		if !c.add(fmt.Sprint(i)) {
			t.Fatalf("%d counts as known", i)
		}
		c.end(fmt.Sprint(i), "")
	}
	if len(c.byID) != maxHandled || len(c.order) != maxHandled {
		t.Fatalf("%d commands, %d in order", len(c.byID), len(c.order))
	}
	if c.add(fmt.Sprint(maxHandled)) || !c.add("0") {
		t.Fatal("the oldest are not the ones forgotten")
	}
	if c.add("running") {
		t.Fatal("a command that is still going on was forgotten")
	}
}

// A late original must not be answered even while the agent refuses new work: the
// refusal would end the command before its re-send arrives.
func TestLateOriginalIsNotRefusedByAStoppingAgent(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	disowned := uuid.NewString()
	if _, err := p.store.Disown(disowned, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	p.StopAcceptingCommands()
	res := p.HandleCommand(websocket.Command{ID: disowned, Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	if res.Status != "duplicate" || p.resultOutbox.has(disowned) {
		t.Fatalf("answered %+v", res)
	}
	p.wantState(t, disowned, cmdstore.StateDisowned)
	if res := p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType}); res.Error != shuttingDownError {
		t.Fatalf("another command was answered %+v", res)
	}
}

// backup_run has no command row, so a REST submit of its refusal could only fail.
func TestRefusedBackupRunIsNotSubmittedOverREST(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	failWrites(p)
	session := p.commandJournal.Session()
	backup, other := uuid.NewString(), uuid.NewString()
	for id, typ := range map[string]string{backup: tools.CmdBackupRun, other: deliveryTestType} {
		if res := p.HandleCommand(websocket.Command{ID: id, Type: typ, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)}); !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
			t.Fatalf("answered %+v", res)
		}
	}
	awaitCond(t, "the other refusal", func() bool { return len(api.submitted(other)) == 1 })
	time.Sleep(50 * time.Millisecond)
	if got := api.submitted(backup); len(got) != 0 {
		t.Fatalf("submitted %+v", got)
	}
}
