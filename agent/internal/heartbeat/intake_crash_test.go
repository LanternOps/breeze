package heartbeat

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// The agent is killed at each step between the arrival of a command and the
// acknowledgement of its result, and started again on the same disk. Whatever
// the step: the command runs at most once, and the server gets one result.

func recordExecution(t *testing.T, dir string) {
	f, err := os.OpenFile(filepath.Join(dir, "executions"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("ran\n")
	_ = f.Close()
}

func executionsIn(dir string) int {
	raw, _ := os.ReadFile(filepath.Join(dir, "executions"))
	return strings.Count(string(raw), "ran\n")
}

// TestIntakeCrashHelper is the process the crash tests kill. It is not a test of
// its own.
func TestIntakeCrashHelper(t *testing.T) {
	scenario := os.Getenv(crashScenarioEnv)
	if scenario == "" {
		t.Skip("helper process for the crash-point tests")
	}
	dir, url := os.Getenv(crashRootEnv), os.Getenv(crashURLEnv)
	parkHere := func() {
		if err := os.WriteFile(filepath.Join(dir, "ready"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Minute) // killed here
		os.Exit(3)
	}
	p := startIntakeProcess(t, url, dir, func(Command) tools.CommandResult {
		recordExecution(t, dir)
		return completed()
	})
	when := func(call string) (before func(string, string) error, after func(string, string)) {
		return func(c, _ string) error {
				if c == call {
					parkHere()
				}
				return nil
			}, func(c, _ string) {
				if c == call {
					parkHere()
				}
			}
	}
	switch scenario {
	case "accepted-not-queued":
		_, after := when("Intake")
		p.store.hook(nil, after)
	case "executed-not-stored":
		p.resultOutbox.faultFn = func(string) error { parkHere(); return nil }
	case "stored-not-finished":
		before, _ := when("Finish")
		p.store.hook(before, nil)
	case "finished-not-handed-off":
		_, after := when("Finish")
		p.store.hook(nil, after)
	case "disowned-not-answered":
		_, after := when("Disown")
		p.store.hook(nil, after)
		connectWS(t, p.Heartbeat, url) // the server asks
		time.Sleep(5 * time.Minute)
	case "acked-not-recorded":
		// The ack removes the stored result and records itself, each in the
		// background. The kill comes before either. Whoever uses the outbox's disk
		// next removes the result as well, and the replay that the connect starts
		// can come to that after the ack, so there is none in this process.
		p.resultOutbox.cleaner.Add(func() { select {} })
		p.replays.Add(func() { select {} })
		before, _ := when("Acked")
		p.store.hook(before, nil)
		if os.Getenv(crashPathEnv) != "heartbeat" { // there REST acknowledges it
			connectWS(t, p.Heartbeat, url) // the server delivers the command
			time.Sleep(5 * time.Minute)
		}
	}
	if os.Getenv(crashPathEnv) == "heartbeat" {
		p.takePolled([]Command{{ID: testUUID(1), Type: deliveryTestType, session: p.commandJournal.Session()}})
		time.Sleep(5 * time.Minute)
	}
	p.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	os.Exit(3)
}

const crashPathEnv = "BREEZE_INTAKE_CRASH_PATH"

// killIntakeAt kills an agent at scenario, on each path, and hands the next
// process, connected to a server that acknowledges, to check.
func killIntakeAt(t *testing.T, scenario string, check func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string)) {
	for _, path := range intakePaths {
		t.Run(path.name, func(t *testing.T) {
			t.Setenv(crashPathEnv, path.name)
			rest := 403
			if scenario == "acked-not-recorded" && path.name == "heartbeat" {
				rest = 200
			}
			dead := newFakeAPI(t, true, restStatus(rest, `{}`))
			dead.send = []any{map[string]any{"id": testUUID(1), "type": deliveryTestType}}
			dir := killHelperAt(t, "TestIntakeCrashHelper", scenario, dead.URL, nil)
			if !acceptedOnDisk(t, dir, testUUID(1)) {
				t.Fatal("the command got as far as this without a record on disk")
			}

			api := newFakeAPI(t, true, restStatus(200, `{}`))
			p := startIntakeProcess(t, api.URL, dir, func(Command) tools.CommandResult {
				recordExecution(t, dir)
				return completed()
			})
			connectWS(t, p.Heartbeat, api.URL)
			waitForEmptyOutbox(t, p.resultOutbox)
			check(t, p, api, dir)

			// The server, which does not know what happened, sends it again.
			before := executionsIn(dir)
			for _, again := range intakePaths {
				restAPI := newRestAPI(t, 200)
				again.deliver(t, p, restAPI, Command{ID: testUUID(1), Type: deliveryTestType})
			}
			if n := executionsIn(dir); n != before {
				t.Fatalf("a second delivery after the restart ran the command: %d runs, %d before", n, before)
			}
		})
	}
}

func wantOneResult(t *testing.T, api *fakeAPI, check func(websocket.CommandResult) bool) {
	t.Helper()
	if frames := api.framesFor(testUUID(1)); len(frames) != 1 || !check(frames[0]) {
		t.Fatalf("the next process sent %+v", frames)
	}
}

func isInterrupted(r websocket.CommandResult) bool {
	return r.Status == "failed" && r.Error == interruptedCommandError && r.ExitCode != 0
}

func isRealResult(r websocket.CommandResult) bool {
	return r.Status == "completed" && r.Stdout == "done"
}

func TestKillAfterAcceptFsyncBeforeQueue_ReportedInterruptedNeverRun(t *testing.T) {
	killIntakeAt(t, "accepted-not-queued", func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string) {
		wantOneResult(t, api, isInterrupted)
		if n := executionsIn(dir); n != 0 {
			t.Fatalf("it ran %d times", n)
		}
	})
}

func TestKillBetweenExecuteAndResultWrite_ReportedInterruptedNeverRerun(t *testing.T) {
	killIntakeAt(t, "executed-not-stored", func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string) {
		wantOneResult(t, api, isInterrupted)
		if n := executionsIn(dir); n != 1 {
			t.Fatalf("it ran %d times", n)
		}
	})
}

func TestKillAfterResultFsyncBeforeFinishedLine_ResultWinsReplayed(t *testing.T) {
	killIntakeAt(t, "stored-not-finished", func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string) {
		wantOneResult(t, api, isRealResult)
		if n := executionsIn(dir); n != 1 {
			t.Fatalf("it ran %d times", n)
		}
	})
}

func TestKillAfterFinishedBeforeHandOff_Replayed(t *testing.T) {
	killIntakeAt(t, "finished-not-handed-off", func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string) {
		wantOneResult(t, api, isRealResult)
		if n := executionsIn(dir); n != 1 {
			t.Fatalf("it ran %d times", n)
		}
	})
}

func TestKillAfterAckBeforeAckedLine_ReplayedOnceMoreAndAcked(t *testing.T) {
	killIntakeAt(t, "acked-not-recorded", func(t *testing.T, p *intakeAgentProcess, api *fakeAPI, dir string) {
		wantOneResult(t, api, isRealResult)
		if n := executionsIn(dir); n != 1 {
			t.Fatalf("it ran %d times", n)
		}
		awaitCond(t, "the acknowledgement to be recorded", func() bool {
			e, _ := p.store.Lookup(testUUID(1))
			return e.State == cmdstore.StateAcked
		})
	})
}

// --- what the agent finds at its start ---

func TestDamagedLogAtStartup_ResultsSalvagedAndReplayed_NewStore(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	ids := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	for _, id := range ids {
		p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
		p.wantRuns(t, id, 1)
	}
	old := p.store.Identity()
	p.commandJournal.CloseStore()
	logs, _ := filepath.Glob(filepath.Join(p.root, "commands", "accept-*.log"))
	raw, err := os.ReadFile(logs[0])
	if err != nil {
		t.Fatal(err)
	}
	raw[len(raw)/2] ^= 1
	if err := os.WriteFile(logs[0], raw, 0600); err != nil {
		t.Fatal(err)
	}

	next := startIntakeProcess(t, api.URL, p.root, nil)
	if now := next.store.Identity(); now.StoreID == old.StoreID || len(now.Lineage) != 1 {
		t.Fatalf("identity %+v after damage, was %+v", now, old)
	}
	if got := replayedIDs(next.resultOutbox); len(got) != len(ids) {
		t.Fatalf("replayed %v, want every stored result", got)
	}
	for _, id := range ids {
		if res := next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status != "completed" {
			t.Fatalf("a duplicate was answered %+v, want the stored result", res)
		}
		next.wantRuns(t, id, 0)
	}
}

func copyDisk(t *testing.T, root string) string {
	t.Helper()
	to := filepath.Join(t.TempDir(), "copy")
	if err := os.CopyFS(to, os.DirFS(root)); err != nil {
		t.Fatal(err)
	}
	// CopyFS does not keep modes, and a copied disk does.
	for _, dir := range []string{"commands", resultOutboxDirName} {
		if err := os.Chmod(filepath.Join(to, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	return to
}

// A copied disk gives two agents one history. Each keeps to it on its own; that
// neither is sent a command again while the other is connected is the server's
// rule (spec §4.3, rule 3).
func TestCopiedStoreOnTwoProcesses_EachDedupesLocally(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	before, after := uuid.NewString(), uuid.NewString()
	p.HandleCommand(websocket.Command{ID: before, Type: deliveryTestType})
	p.commandJournal.CloseStore()
	root := copyDisk(t, p.root)

	one := startIntakeProcess(t, api.URL, p.root, nil)
	two := startIntakeProcess(t, api.URL, root, nil)
	for _, agent := range []*intakeAgentProcess{one, two} {
		runs := &executions{}
		countRuns(t, runs) // from here on, of this agent
		for range 2 {
			agent.HandleCommand(websocket.Command{ID: before, Type: deliveryTestType})
			agent.HandleCommand(websocket.Command{ID: after, Type: deliveryTestType})
		}
		if runs.of(before) != 0 || runs.of(after) != 1 {
			t.Fatalf("the earlier command ran %d times, the new one %d", runs.of(before), runs.of(after))
		}
		agent.wantState(t, after, cmdstore.StateFinished)
	}
	a, b := one.store.Identity(), two.store.Identity()
	if a.StoreID != b.StoreID || a.SessionID == b.SessionID {
		t.Fatalf("identities %+v and %+v", a, b)
	}
}

// Nothing of the previous enrolment reaches the server the device is enrolled to
// now: neither its results nor word of the commands it was running.
func TestReenrolWithNewAgentIdStartsNewStore(t *testing.T) {
	root := t.TempDir()
	outboxDir := filepath.Join(root, resultOutboxDirName)
	before := openCommandJournal(outboxOf(outboxDir, "agent-a"))
	running, finished := uuid.NewString(), uuid.NewString()
	for _, id := range []string{running, finished} {
		if _, err := before.Intake(Command{ID: id, Type: deliveryTestType}, nil, func() time.Duration { return time.Hour }, func(cmdstore.IntakeDecision) {}); err != nil {
			t.Fatal(err)
		}
	}
	mustPut(t, outboxOf(outboxDir, "agent-a"), testResult(finished))
	// And what an older release had left, whose owner nobody noted.
	olderResult, olderRunning := uuid.NewString(), uuid.NewString()
	mustPut(t, newResultOutbox(outboxDir), testResult(olderResult))
	newCommandJournal(commandJournalDir(outboxDir)).Begin(Command{ID: olderRunning, Type: deliveryTestType})
	old := before.store.store.Identity()
	before.CloseStore()

	o := outboxOf(outboxDir, "agent-b")
	after := openCommandJournal(o)
	defer after.CloseStore()
	if n := after.Recover(o); n != 0 {
		t.Fatalf("%d commands of the previous enrolment reported", n)
	}
	if got := replayedIDs(o); len(got) != 0 {
		t.Fatalf("%v would be sent to the new server", got)
	}
	if now := after.store.store.Identity(); now.StoreID == old.StoreID || len(now.Lineage) != 1 {
		t.Fatalf("identity %+v, was %+v", now, old)
	}
	for _, id := range []string{running, finished, olderResult, olderRunning} {
		if e, ok := after.store.store.Lookup(id); ok {
			t.Fatalf("the new store lists %s: %+v", id, e)
		}
	}
	if left := jsonFilesIn(t, commandJournalDir(outboxDir)); len(left) != 0 {
		t.Fatalf("journal %v", left)
	}
}

// legacyDisk is what the release before the command store leaves: one command it
// was running and one result it could not deliver, both of the same enrolment.
func legacyDisk(t *testing.T) (root, running, finished string) {
	t.Helper()
	root = t.TempDir()
	dir := filepath.Join(root, resultOutboxDirName)
	running, finished = uuid.NewString(), uuid.NewString()
	j := newCommandJournal(commandJournalDir(dir))
	j.Begin(Command{ID: running, Type: tools.CmdInstallPatches})
	j.Begin(Command{ID: finished, Type: deliveryTestType}) // died before the journal entry was cleared
	mustPut(t, newResultOutbox(dir), testResult(finished))
	return root, running, finished
}

func wantImported(t *testing.T, p *intakeAgentProcess, running, finished string) {
	t.Helper()
	results := map[string]string{}
	p.resultOutbox.Replay(func(r websocket.CommandResult) error {
		if _, twice := results[r.CommandID]; twice {
			t.Errorf("%s is sent twice", r.CommandID)
		}
		results[r.CommandID] = r.Status + " " + r.Error
		return nil
	}, nil)
	if len(results) != 2 || results[finished] != "completed " || results[running] != "failed "+interruptedCommandError {
		t.Fatalf("results %v", results)
	}
	if left := jsonFilesIn(t, commandJournalDir(p.resultOutbox.dir)); len(left) != 0 {
		t.Fatalf("journal files %v left", left)
	}
	for _, id := range []string{running, finished} {
		p.wantState(t, id, cmdstore.StateFinished)
		p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
		p.wantRuns(t, id, 0)
	}
}

func TestExistingJournalAndOutboxImportedOnFirstStart(t *testing.T) {
	root, running, finished := legacyDisk(t)
	wantImported(t, startIntakeProcess(t, newRestAPI(t, 403).URL, root, nil), running, finished)
}

// An import that did not get to its end is made up for, and one that is done
// over changes nothing.
func TestImportDoneTwice(t *testing.T) {
	t.Run("the agent died after the store was created", func(t *testing.T) {
		root, running, finished := legacyDisk(t)
		o := outboxOf(filepath.Join(root, resultOutboxDirName), intakeAgent)
		j := openCommandJournal(o)
		if n := len(j.unfinished()); n != 1 {
			t.Fatalf("setup: %d commands imported as running", n)
		}
		j.CloseStore() // before Recover
		wantImported(t, startIntakeProcess(t, newRestAPI(t, 403).URL, root, nil), running, finished)
	})
	t.Run("the store was lost and is created again", func(t *testing.T) {
		root, running, finished := legacyDisk(t)
		journal := commandJournalDir(filepath.Join(root, resultOutboxDirName))
		saved := t.TempDir()
		if err := os.CopyFS(filepath.Join(saved, "j"), os.DirFS(journal)); err != nil {
			t.Fatal(err)
		}
		api := newRestAPI(t, 403)
		p := startIntakeProcess(t, api.URL, root, nil)
		wantImported(t, p, running, finished)
		p.commandJournal.CloseStore()
		if err := os.RemoveAll(filepath.Join(root, "commands")); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(journal); err != nil {
			t.Fatal(err)
		}
		if err := os.CopyFS(journal, os.DirFS(filepath.Join(saved, "j"))); err != nil {
			t.Fatal(err)
		}
		wantImported(t, startIntakeProcess(t, api.URL, root, nil), running, finished)
	})
	t.Run("a journal file that could not be deleted", func(t *testing.T) {
		root, running, _ := legacyDisk(t)
		journal := commandJournalDir(filepath.Join(root, resultOutboxDirName))
		file := filepath.Join(journal, running+".json")
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		api := newRestAPI(t, 403)
		p := startIntakeProcess(t, api.URL, root, nil)
		meta, _ := p.resultOutbox.lookup(running)
		p.onResultAcked(running, meta.gen)
		if err := os.WriteFile(file, raw, 0600); err != nil {
			t.Fatal(err)
		}
		p = p.restart(t, api.URL, nil)
		if p.resultOutbox.has(running) {
			t.Fatal("reported again after the server acknowledged it")
		}
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatalf("the file stays: %v", err)
		}
	})
}

// The previous release ignores commands/ and reads the outbox and the journal
// files, which this one still writes. Its own are honoured when the agent comes
// back.
func TestDowngradeAndBack(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	pending, running := uuid.NewString(), uuid.NewString()
	p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: pending, Type: deliveryTestType}))
	p.startedAndKilled(t, Command{ID: running, Type: deliveryTestType})
	identity := p.store.Identity()
	p.commandJournal.CloseStore()

	// The previous release: no store, no agent ids.
	outboxDir := p.resultOutbox.dir
	old := newResultOutbox(outboxDir)
	oldJournal := newCommandJournal(commandJournalDir(outboxDir))
	oldJournal.Recover(old)
	if got := replayedIDs(old); !slices.Equal(got, []string{pending, running}) {
		t.Fatalf("the previous release sends %v, want the pending result and the interrupted command", got)
	}
	ackOnSocket(old, pending)
	ackOnSocket(old, running)
	oldRunning, oldPending := uuid.NewString(), uuid.NewString()
	oldJournal.Begin(Command{ID: oldRunning, Type: deliveryTestType})
	mustPut(t, old, testResult(oldPending))

	next := startIntakeProcess(t, api.URL, p.root, nil)
	if now := next.store.Identity(); now.StoreID != identity.StoreID || len(now.Lineage) != 2 {
		t.Fatalf("identity %+v, was %+v", now, identity)
	}
	results := map[string]string{}
	for _, r := range flushAll(t, next.resultOutbox) {
		results[r.CommandID] = r.Status
	}
	// The store does not know that running was reported meanwhile. The server
	// ignores the second report: it keeps the first terminal result of a row.
	if len(results) != 3 || results[running] != "failed" || results[oldRunning] != "failed" || results[oldPending] != "completed" {
		t.Fatalf("after the way back: %v", results)
	}
	for _, id := range []string{pending, running, oldRunning, oldPending} {
		next.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: next.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
		next.wantRuns(t, id, 0)
	}
}

// A second agent process on the same disk gets no store. It works as before,
// names no session, and leaves the first one's commands alone.
func TestSecondAgentProcessRunsWithoutAStore(t *testing.T) {
	api := newRestAPI(t, 403)
	started, resume := make(chan struct{}), make(chan struct{})
	p := startIntakeProcess(t, api.URL, t.TempDir(), func(cmd Command) tools.CommandResult {
		if cmd.ID == testUUID(1) {
			close(started)
			<-resume
		}
		return completed()
	})
	first := make(chan websocket.CommandResult, 1)
	p.background(func() { first <- p.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType}) })
	<-started

	second := newDeliveryHeartbeat(t, api.URL, p.resultOutbox.dir, nil)
	second.resultOutbox = outboxOf(p.resultOutbox.dir, intakeAgent)
	second.commandJournal = openCommandJournal(second.resultOutbox)
	second.stopChan = make(chan struct{})
	defer close(second.stopChan)
	if second.commandJournal.store != nil || second.commandJournal.Session() != "" {
		t.Fatal("two processes use one store")
	}
	second.recoverCommands()
	if got := replayedIDs(second.resultOutbox); len(got) != 0 {
		t.Fatalf("the second process reported %v, which the first one is running", got)
	}
	if res := second.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType}); res.Status != "duplicate" {
		t.Fatalf("answered %+v for a command the first process is running", res)
	}
	id := uuid.NewString()
	if res := second.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType}); res.Status != "completed" {
		t.Fatalf("answered %+v", res)
	}
	p.wantRuns(t, id, 1)
	close(resume)
	if res := <-first; res.Status != "completed" {
		t.Fatalf("the first process answered %+v", res)
	}
}

// The process that is just ending may still hold the store when its successor
// starts.
func TestStartWaitsForItsPredecessorToLetGoOfTheStore(t *testing.T) {
	root := t.TempDir()
	o := outboxOf(filepath.Join(root, resultOutboxDirName), intakeAgent)
	before := openCommandJournal(o)
	time.AfterFunc(100*time.Millisecond, before.CloseStore)
	after := openCommandJournal(o)
	defer after.CloseStore()
	if after.store == nil {
		t.Fatal("the agent runs without a store until its next start")
	}
}

// Without a durable directory nothing changes at all.
func TestAgentWithoutADurableDirectory(t *testing.T) {
	api := newRestAPI(t, 200)
	runs := 0
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), func() tools.CommandResult { runs++; return completed() })
	h.resultOutbox.disableDurability()
	h.commandJournal = openCommandJournal(h.resultOutbox)
	if h.commandJournal.store != nil {
		t.Fatal("a store in a directory the system may clear")
	}
	h.recoverCommands()
	for range 2 {
		h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	}
	if runs != 1 {
		t.Fatalf("ran %d times", runs)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(h.resultOutbox.dir), "commands")); !os.IsNotExist(err) {
		t.Fatalf("commands/ exists: %v", err)
	}
	h.commandJournal.CloseStore()
}

// The constructor is where the store is opened and the client is told of it;
// losing either would silently leave the agent without.
func TestNewWithVersion_OpensTheCommandStore(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	outboxDir, _ := resultOutboxDir()
	if !strings.HasPrefix(outboxDir, home) {
		t.Skipf("outbox dir %q is not under the test HOME on this host; cannot isolate", outboxDir)
	}
	h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", ServerURL: "http://127.0.0.1:1", AuthToken: "t"}, "test", nil, nil)
	defer h.commandJournal.CloseStore()
	if h.commandJournal.store == nil || h.commandJournal.store.onSession == nil {
		t.Fatal("no command store")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(outboxDir), "commands", "store.json")); err != nil {
		t.Fatal(err)
	}
	ws := websocket.New(&websocket.Config{ServerURL: "http://127.0.0.1:1", AgentID: "agent-1", AuthToken: secmem.NewSecureString("t")}, h.HandleCommand)
	h.SetWebSocketClient(ws)
	if ws.SessionID == nil || ws.SessionID() == "" || ws.SessionID() != h.commandJournal.store.store.Identity().SessionID {
		t.Fatal("the websocket client does not know the session")
	}
}

// A result that could not be stored was sent all the same. Until the server
// answers for it the store keeps the command as accepted, so that a restart
// reports it; the answer closes the record.
func TestResultThatCannotBeStoredLeavesTheCommandAccepted(t *testing.T) {
	acked := func(p *intakeAgentProcess, id string) { p.onResultAcked(id, 0) }
	rejected := func(p *intakeAgentProcess, id string) { p.onResultRejected(id, 0) }
	for name, tc := range map[string]struct {
		rest    int
		refused bool // by the pool; the command does not run
		answer  func(p *intakeAgentProcess, id string)
		want    cmdstore.State
	}{
		"no answer":                      {403, false, nil, cmdstore.StateAccepted},
		"acknowledged":                   {403, false, acked, cmdstore.StateAcked},
		"rejected":                       {403, false, rejected, cmdstore.StateFinished},
		"taken over REST":                {200, false, nil, cmdstore.StateAcked},
		"a refusal, no answer":           {403, true, nil, cmdstore.StateAccepted},
		"a refusal, acknowledged":        {403, true, acked, cmdstore.StateAcked},
		"a refusal, taken over REST too": {200, true, nil, cmdstore.StateAcked},
	} {
		t.Run(name, func(t *testing.T) {
			api := newRestAPI(t, tc.rest)
			p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
			p.resultOutbox.faultFn = func(string) error { return os.ErrPermission }
			if tc.refused {
				p.pool.StopAccepting()
			}
			id := uuid.NewString()
			res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType})
			p.onWSResultHandedOff(res)
			awaitCond(t, "the REST submit", func() bool { return len(api.submitted(id)) == 1 })
			if tc.answer != nil {
				tc.answer(p, id)
			}
			awaitCond(t, "the record", func() bool {
				<-p.commandJournal.cleaner.Flushed()
				e, _ := p.store.Lookup(id)
				return e.State == tc.want
			})
			p.resultOutbox.faultFn = nil
			next := p.restart(t, api.URL, nil)
			if got := next.resultOutbox.has(id); got != (tc.want == cmdstore.StateAccepted) {
				t.Fatalf("reported at the next start: %v, with the command %s", got, tc.want)
			}
		})
	}
}

// The "started" reply of a backup is no result. The outcome follows under the
// same id, and the ack of the reply says nothing about it.
func TestBackupReplyAndOutcomeInTheStore(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	prev := handlerRegistry[tools.CmdBackupRun]
	handlerRegistry[tools.CmdBackupRun] = func(_ *Heartbeat, cmd Command) tools.CommandResult {
		p.runs.add(cmd.ID)
		return tools.CommandResult{Status: "completed", Stdout: `{"started":true}`}
	}
	defer func() { handlerRegistry[tools.CmdBackupRun] = prev }()
	id := uuid.NewString()
	run := websocket.Command{ID: id, Type: tools.CmdBackupRun}
	res := p.HandleCommand(run)
	p.wantState(t, id, cmdstore.StateAccepted) // until the reply is on its way, a restart reports the run stopped
	p.onWSResultHandedOff(res)
	p.wantState(t, id, cmdstore.StateFinished)
	p.onResultAcked(id, 0) // the reply's
	<-p.commandJournal.cleaner.Flushed()
	p.wantState(t, id, cmdstore.StateFinished)

	mustPut(t, p.resultOutbox, testResult(id)) // the outcome
	if again := p.HandleCommand(run); again.Result != "ok" {
		t.Fatalf("a duplicate was answered %+v, want the outcome", again)
	}
	meta, _ := p.resultOutbox.lookup(id)
	p.onResultAcked(id, meta.gen)
	<-p.commandJournal.cleaner.Flushed()
	p.wantState(t, id, cmdstore.StateAcked)
	p.wantRuns(t, id, 1)
}
