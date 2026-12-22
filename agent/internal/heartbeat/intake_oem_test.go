package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/oemupdates"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// With a command store the journal's deferred results (#14541) live there: a
// vendor run whose tool outlived the agent stays accepted, unreported, until the
// tool is done.

// withStore gives the agent process a command store beside its outbox.
func withStore(h *Heartbeat) {
	h.resultOutbox.agentID = intakeAgent
	h.commandJournal = openCommandJournal(h.resultOutbox)
}

func TestVendorRunThatOutlivesTheAgentInTheStore(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := startAgentProcess(t, srv, v.root, withStore)
	srv.send <- map[string]any{"id": journalTestCmdID, "type": tools.CmdOemUpdateRun, "payload": oemPayload(t, nil)}
	v.waitStep(t, "/scan")
	v.exit <- struct{}{} // the scan ends
	v.waitStep(t, "/applyUpdates")
	if !p.h.commandJournal.Running(journalTestCmdID) {
		t.Fatal("the run does not count as running")
	}

	p.stop()
	waitClosed(t, p.answered, "the stop to reach the run's delivery")
	srv.noResult(t, "after the agent stop")
	if pending := jsonFilesIn(t, v.root); len(pending) != 0 {
		t.Fatalf("outbox = %v after the agent stop; the next connect would report the run", pending)
	}
	v.agentDies(t)

	// The next agent start, in the constructor's order.
	next := startAgentProcess(t, srv, v.root, withStore, func(h *Heartbeat) {
		if h.commandJournal.store == nil {
			t.Fatal("the store was not let go at the stop")
		}
		h.recoverCommands()
		if pending := jsonFilesIn(t, v.root); len(pending) != 0 {
			t.Fatalf("%v reported while the tool still runs", pending)
		}
		recoverOemRunsAtStart(h.commandJournal, h.resultOutbox)
	})
	defer next.h.commandJournal.CloseStore()
	state := func() cmdstore.State {
		e, _ := next.h.commandJournal.store.store.Lookup(journalTestCmdID)
		return e.State
	}
	if state() != cmdstore.StateAccepted {
		t.Fatalf("state %q while the tool runs", state())
	}
	awaitCond(t, "the socket", next.ws.IsConnected)
	// The server sends the run again: it still goes on.
	if again := next.h.HandleCommand(websocket.Command{ID: journalTestCmdID, Type: tools.CmdOemUpdateRun}); again.Status != "duplicate" {
		t.Fatalf("a second delivery answered %+v; it would close the run on the server", again)
	}

	tick, watchDone := make(chan time.Time), make(chan struct{})
	go func() {
		watchOrphanedOemRun(next.h.stopChan, tick, next.h.commandJournal, next.h.resultOutbox, next.h.flushOutboxIfConnected)
		close(watchDone)
	}()
	sendTick(t, tick, watchDone)
	srv.noResult(t, "while the tool still runs")
	v.toolExits(t, "dell-apply.out", orphanApplyFailed)
	sendTick(t, tick, watchDone)
	if got := srv.oneRunResult(t); got.Outcome != oemupdates.OutcomeFailed || errorCodeString(got) != "updates_failed" {
		t.Fatalf("result = %+v; want what the tool reported", got)
	}
	waitClosed(t, watchDone, "the watch")
	v.reportedOnce(t)
	awaitCond(t, "the record to be closed", func() bool { return state() == cmdstore.StateAcked })
}

// The run of an older release, in a journal file: imported into the store, it
// is deferred all the same and reported once.
func TestDeferredRunOfAnOlderReleaseIsImported(t *testing.T) {
	rig := newOrphanRig(t) // leaves a journal file
	rig.outbox.agentID = intakeAgent
	j := openCommandJournal(rig.outbox)
	defer j.CloseStore()
	if n := j.Recover(rig.outbox); n != 0 {
		t.Fatalf("reported %d results while the tool still runs", n)
	}
	if got := j.unfinished(); len(got) != 1 || got[0].ID != journalTestCmdID {
		t.Fatalf("unfinished %v", got)
	}
	rig.toolFinishes(t)
	if !j.RecoverOne(journalTestCmdID, rig.outbox) || j.RecoverOne(journalTestCmdID, rig.outbox) {
		t.Fatal("want one report")
	}
	if got := rig.reported(t); len(got) != 1 {
		t.Fatalf("reported %+v", got)
	}
	if left := jsonFilesIn(t, commandJournalDir(rig.root)); len(left) != 0 || len(j.unfinished()) != 0 {
		t.Fatalf("left: files %v, records %v", left, j.unfinished())
	}
}
