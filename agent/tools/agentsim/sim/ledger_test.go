package sim

import (
	"slices"
	"strings"
	"testing"
	"time"
)

const dev = "device-1"

func timedOutRow() RowState { return RowState{Status: "failed", TimedOut: true, Result: "timeout"} }

func completedRowState() RowState { return RowState{Status: "completed", Result: "completed"} }

// ran records one delivery that executed and finished.
func ran(l *Ledger, id string) {
	l.Delivered(id, dev)
	l.Accepted(id)
	l.ExecutionStarted(id)
	l.ExecutionFinished(id)
}

func TestLedgerCountsDeliveriesAndExecutionsSeparately(t *testing.T) {
	l := NewLedger()
	l.Dispatched("c1", dev)
	l.Delivered("c1", dev)
	l.Delivered("c1", dev)
	l.Delivered("c1", dev)
	l.Accepted("c1")
	l.ExecutionStarted("c1")
	d, e := l.Counts("c1")
	if d != 3 || e != 1 {
		t.Fatalf("deliveries %d executions %d, want 3 and 1", d, e)
	}
}

func TestDuplicateDeliveryOfSameIdIsNotADuplicateExecution(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	l.Delivered("c1", dev)
	ran(l, "once")
	r := l.Report()
	if r.DuplicateExecutions != 0 || r.TransportDuplicates != 1 {
		t.Fatalf("duplicate executions %d, transport duplicates %d, want 0 and 1", r.DuplicateExecutions, r.TransportDuplicates)
	}
}

// A command that was delivered once and never ran (still queued, or dropped by
// a full queue) is not a transport duplicate.
func TestOneDeliveryWithoutExecutionIsNotATransportDuplicate(t *testing.T) {
	l := NewLedger()
	l.Delivered("c1", dev)
	if r := l.Report(); r.TransportDuplicates != 0 {
		t.Fatalf("transport duplicates %d, want 0", r.TransportDuplicates)
	}
}

func TestExecutionsGreaterThanOneIsReportedAsDuplicateExecution(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	ran(l, "c1")
	ran(l, "c2")
	l.SetRow("c1", completedRowState()) // a completed row does not excuse it
	r := l.Report()
	if r.TransportDuplicates != 0 {
		t.Fatalf("an id that ran as often as it arrived is not a transport duplicate: %d", r.TransportDuplicates)
	}
	if r.DuplicateExecutions != 1 || !slices.Equal(r.DuplicateExecutionIDs, []string{"c1"}) {
		t.Fatalf("got %d %v, want c1 only", r.DuplicateExecutions, r.DuplicateExecutionIDs)
	}
}

func TestLostCommandIsRowTimedOutWhileLedgerShowsFinishedOrNeverAccepted(t *testing.T) {
	l := NewLedger()
	ran(l, "finished-timedout")
	l.Dispatched("never-delivered", dev)
	l.Delivered("accepted-only", dev)
	l.Accepted("accepted-only")
	l.storesLost(dev, []string{"accepted-only"})
	ran(l, "finished-completed")
	l.Delivered("refused-failed", dev)
	l.Accepted("refused-failed")
	l.ResultStored("refused-failed", "failed", "why")
	for _, id := range []string{"finished-timedout", "never-delivered", "accepted-only"} {
		l.SetRow(id, timedOutRow())
	}
	l.SetRow("finished-completed", completedRowState())
	l.SetRow("refused-failed", RowState{Status: "failed", Result: "failed", Error: "why"})
	r := l.Report()
	if r.LostCommands == nil || *r.LostCommands != 2 {
		t.Fatalf("lost %v, want 2 (finished and never accepted; accepted-only is uncertain)", r.LostCommands)
	}
	if r.Rows.TimedOut != 3 || r.Rows.Completed != 1 || r.Rows.FailedAsReported != 1 {
		t.Fatalf("rows %+v", r.Rows)
	}
}

func TestReportSplitsLossesByCause(t *testing.T) {
	l := NewLedger()
	l.Dispatched("never", dev)
	ran(l, "lost-1")
	ran(l, "lost-2")
	for _, id := range []string{"unsure-1", "unsure-2", "unsure-3"} {
		l.Delivered(id, dev)
		l.Accepted(id)
		l.ExecutionStarted(id)
	}
	l.storesLost(dev, []string{"unsure-1", "unsure-2", "unsure-3"})
	for _, id := range []string{"never", "lost-1", "lost-2", "unsure-1", "unsure-2", "unsure-3"} {
		l.SetRow(id, timedOutRow())
	}
	r := l.Report()
	want := CauseSplit{NeverAccepted: 1, ResultLost: 2, Uncertain: 3, AfterReinstall: 4}
	if r.Losses == nil || *r.Losses != want || *r.LostCommands != 3 {
		t.Fatalf("losses %+v lost %v, want %+v and 3", r.Losses, r.LostCommands, want)
	}
}

// A short run ends before the server's timeout: rows still sent are split by
// cause, and no loss total is claimed while they are open.
func TestOpenRowsMakeTheResultInconclusive(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	l.Delivered("c2", dev)
	l.SetRow("c1", RowState{Status: "sent"})
	l.SetRow("c2", RowState{Status: "sent"})
	r := l.Report()
	if r.Conclusive || r.LostCommands != nil || *r.Open != (CauseSplit{NeverAccepted: 1, ResultLost: 1}) || r.Rows.OpenSent != 2 {
		t.Fatalf("conclusive %v lost %v open %+v rows %+v", r.Conclusive, r.LostCommands, r.Open, r.Rows)
	}
}

func TestAnUnreadRowOrUnknownDispatchMakesTheResultInconclusive(t *testing.T) {
	for name, spoil := range map[string]func(*Ledger){
		"unreadable":         func(l *Ledger) { ran(l, "x"); l.rowMissing("x", false) },
		"dispatched and 404": func(l *Ledger) { l.Dispatched("x", dev); l.rowMissing("x", true) },
		"never read":         func(l *Ledger) { l.Dispatched("x", dev) },
		"unknown dispatch":   func(l *Ledger) { l.setUnknownDispatches(1, 0) },
		"join error":         func(l *Ledger) { l.setJoinError("boom") },
	} {
		l := NewLedger()
		ran(l, "c1")
		l.SetRow("c1", completedRowState())
		if r := l.Report(); !r.Conclusive || r.LostCommands == nil {
			t.Fatalf("%s: a fully read ledger must be conclusive: %+v", name, r)
		}
		spoil(l)
		if r := l.Report(); r.Conclusive || r.LostCommands != nil {
			t.Fatalf("%s: still conclusive: %+v", name, r)
		}
	}
}

// Only a command nobody could have claimed before the agents stopped is the run
// ending; one that reached an agent, or waited longer, is judged like any other.
func TestPendingRowIsExcludedOnlyWhenTheRunEndedOnIt(t *testing.T) {
	l := NewLedger()
	l.Dispatched("old", dev)
	l.entries["old"].dispatchedAt = time.Now().Add(-time.Hour)
	l.Dispatched("late", dev)
	l.Dispatched("late-ran", dev)
	ran(l, "late-ran")
	completedRow(l)
	l.SetRunEnd(time.Now(), time.Minute)
	for _, id := range []string{"old", "late", "late-ran"} {
		l.SetRow(id, RowState{Status: "pending"})
		l.SetRow(id, timedOutRow())
	}
	r := l.Report()
	want := CauseSplit{NeverAccepted: 1, ResultLost: 1}
	if *r.Losses != want || r.Rows.CutOffByRunEnd != 1 {
		t.Fatalf("losses %+v rows %+v", r.Losses, r.Rows)
	}
}

func TestWorkCutOffByTheRunEndingIsNotALoss(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	l.cutOff("c1")
	l.SetRow("c1", timedOutRow())
	completedRow(l)
	r := l.Report()
	if *r.LostCommands != 0 || r.Rows.CutOffByRunEnd != 1 {
		t.Fatalf("lost %v rows %+v", r.LostCommands, r.Rows)
	}
}

func TestCompletedRowThatNeverExecutedIsSurfaced(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Dispatched("c1", dev)
	l.SetRow("c1", completedRowState())
	if r := l.Report(); r.Rows.CompletedNeverExecuted != 1 || r.Conclusive {
		t.Fatalf("rows %+v conclusive %v", r.Rows, r.Conclusive)
	}
}

// Every way a row can contradict what the agent did leaves the run without a
// verdict: "nothing lost" would rest on a server answer known to be wrong.
func TestRowsThatContradictTheAgentAreNotAPass(t *testing.T) {
	early := RowState{Status: "failed", Result: notReceived}
	for name, c := range map[string]struct {
		agent func(*Ledger)
		row   RowState
		count func(LedgerRows) uint64
	}{
		"completed while still running": {func(l *Ledger) { l.Accepted("c1"); l.ExecutionStarted("c1") }, completedRowState(),
			func(r LedgerRows) uint64 { return r.CompletedUnproven }},
		"completed though the agent reported a failure": {func(l *Ledger) { l.Accepted("c1"); l.ResultStored("c1", "failed", "why") }, completedRowState(),
			func(r LedgerRows) uint64 { return r.CompletedUnproven }},
		"finished, then cancelled": {func(l *Ledger) { ran(l, "c1") }, RowState{Status: "cancelled"},
			func(r LedgerRows) uint64 { return r.FailedAfterFinish }},
		"not received, though the agent ran it": {func(l *Ledger) { ran(l, "c1") }, early,
			func(r LedgerRows) uint64 { return r.NotReceivedUnproven }},
		"not received, and the agent never said so": {func(*Ledger) {}, early,
			func(r LedgerRows) uint64 { return r.NotReceivedUnproven }},
		"completed with no result in the row": {func(l *Ledger) { ran(l, "c1") }, RowState{Status: "completed"},
			func(r LedgerRows) uint64 { return r.CompletedUnproven }},
		"failed for another reason than the agent's": {func(l *Ledger) { l.Accepted("c1"); l.ResultStored("c1", "failed", "why") },
			RowState{Status: "failed", Result: "failed", Error: "device went offline"}, func(r LedgerRows) uint64 { return r.OtherTerminal }},
		"cancelled, never delivered": {func(*Ledger) {}, RowState{Status: "cancelled", Result: "cancelled"},
			func(r LedgerRows) uint64 { return r.OtherTerminal }},
		"a status the ledger does not know": {func(*Ledger) {}, RowState{Status: "held"},
			func(r LedgerRows) uint64 { return r.OtherTerminal }},
		"not received, though the agent accepted it": {func(l *Ledger) { l.Accepted("c1") }, early,
			func(r LedgerRows) uint64 { return r.NotReceivedUnproven }},
	} {
		l := NewLedger()
		completedRow(l)
		l.Delivered("c1", dev)
		c.agent(l)
		l.SetRow("c1", c.row)
		if r := l.Report(); r.Conclusive || r.LostCommands != nil || c.count(r.Rows) != 1 {
			t.Errorf("%s: conclusive %v rows %+v", name, r.Conclusive, r.Rows)
		}
	}
}

// not_received is the server's early, honest answer for a command the agent
// proved it never accepted. It is counted, and is not a loss.
func TestNotReceivedIsCountedAndNotALoss(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Dispatched("c1", dev)
	l.Disowned("c1")
	l.SetRow("c1", RowState{Status: "failed", Result: notReceived})
	r := l.Report()
	if !r.Conclusive || *r.LostCommands != 0 || r.Rows.NotReceived != 1 || r.Rows.OtherTerminal != 0 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
}

// A failure the agent itself reported (interrupted by a restart, refused by a
// full queue) is a delivered result, not a loss and not "another reason".
func TestAFailureTheAgentReportedIsADeliveredResult(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Delivered("c1", dev)
	l.Accepted("c1")
	l.ExecutionStarted("c1")
	l.ResultStored("c1", "failed", "why")
	l.SetRow("c1", RowState{Status: "failed", Result: "failed", Error: "why"})
	r := l.Report()
	if !r.Conclusive || *r.LostCommands != 0 || r.Rows.FailedAsReported != 1 || r.Rows.OtherTerminal != 0 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
	l.SetRow("c1", timedOutRow()) // the same report, never delivered
	if r := l.Report(); *r.LostCommands != 1 || r.Losses.ResultLost != 1 {
		t.Fatalf("losses %+v", r.Losses)
	}
}

// Every accepted command ends with a stored result unless its store is lost, so
// one that does not is a gap in the simulator, not an outcome.
func TestUncertainWithoutALostStoreIsNotConclusive(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Delivered("c1", dev)
	l.Accepted("c1")
	l.SetRow("c1", timedOutRow())
	if r := l.Report(); r.Conclusive || r.Losses.Uncertain != 1 || r.Losses.AfterReinstall != 0 {
		t.Fatalf("report %+v losses %+v", r, r.Losses)
	}
	l.storesLost(dev, []string{"c1"})
	if r := l.Report(); !r.Conclusive || *r.LostCommands != 0 || r.Losses.AfterReinstall != 1 {
		t.Fatalf("report %+v losses %+v", r, r.Losses)
	}
}

// A reinstall explains a loss; it does not remove it from the total.
func TestAResultLostWithItsStoreIsStillLost(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Dispatched("undelivered", dev)
	ran(l, "c1")
	l.storesLost(dev, []string{"c1"})
	l.Dispatched("later", dev)
	for _, id := range []string{"c1", "undelivered", "later"} {
		l.SetRow(id, timedOutRow())
	}
	r := l.Report()
	want := CauseSplit{NeverAccepted: 2, ResultLost: 1, AfterReinstall: 2} // not the one queued after it
	if *r.Losses != want || *r.LostCommands != 3 {
		t.Fatalf("losses %+v lost %v, want %+v and 3", r.Losses, *r.LostCommands, want)
	}
}

// The agent still had the result when the run ended: said, and still a loss.
func TestAResultHeldWhenTheRunEndedIsNamed(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	ran(l, "c1")
	l.heldAtRunEnd("c1", false)
	l.SetRow("c1", timedOutRow())
	if r := l.Report(); *r.LostCommands != 1 || r.Rows.HeldAtRunEnd != 1 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
	ran(l, "dropped")
	l.resultDropped("dropped")
	l.heldAtRunEnd("dropped", true) // new, but a fault lost it, not the end of the run
	l.SetRow("dropped", timedOutRow())
	if r := l.Report(); *r.LostCommands != 2 || r.Rows.CutOffByRunEnd != 0 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
	ran(l, "c2")
	l.heldAtRunEnd("c2", false) // its acknowledgement was cut off, the row was not
	l.SetRow("c2", completedRowState())
	if r := l.Report(); r.Rows.HeldAtRunEnd != 2 {
		t.Fatalf("a completed row is not held: %+v", r.Rows)
	}
}

// Without the server's row status, losses are unknown, never zero.
func TestLossesAreAbsentWhenNoRowWasRead(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	r := l.Report()
	if r.Conclusive || r.LostCommands != nil || r.Losses != nil || r.Open != nil {
		t.Fatalf("losses reported without any row status: %+v", r)
	}
}

// completedRow gives a ledger one ordinary delivered and completed command.
func completedRow(l *Ledger) {
	ran(l, "ok")
	l.SetRow("ok", completedRowState())
}

// An agent that beat after the command was queued could have claimed it: a row
// still pending then is a delivery failure, however late it was queued.
func TestPendingRowIsNotCutOffWhenItsAgentBeatAfterTheDispatch(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Dispatched("c1", dev)
	l.Heartbeat(dev, time.Now().Add(time.Millisecond))
	l.SetRunEnd(time.Now().Add(time.Second), time.Minute)
	l.SetRow("c1", RowState{Status: "pending"})
	if r := l.Report(); r.Rows.CutOffByRunEnd != 0 || r.Conclusive || r.Open.NeverAccepted != 1 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
}

func TestARunThatDeliveredNothingIsNotConclusive(t *testing.T) {
	l := NewLedger()
	l.Dispatched("c1", dev)
	l.SetRunEnd(time.Now(), time.Minute)
	l.SetRow("c1", RowState{Status: "pending"})
	if r := l.Report(); r.Conclusive || r.LostCommands != nil {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
}

func TestACommanderThatStoppedEarlyMakesTheResultInconclusive(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.setCommanderError("login: HTTP 429")
	if r := l.Report(); r.Conclusive || r.CommanderError == "" {
		t.Fatalf("report %+v", r)
	}
}

// The simulator only reports success, so a failed row behind a finished command
// is a result the server did not apply.
func TestAFinishedCommandWithAFailedRowIsNotAPass(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	ran(l, "c1")
	l.SetRow("c1", RowState{Status: "failed"})
	if r := l.Report(); r.Conclusive || r.Rows.FailedAfterFinish != 1 {
		t.Fatalf("report %+v rows %+v", r, r.Rows)
	}
}

// Two spellings of a UUID are one command to the server, so running both is a
// duplicate execution.
func TestAnotherSpellingOfAnIDIsTheSameCommand(t *testing.T) {
	for _, again := range []string{strings.ToUpper(idA), strings.ReplaceAll(idA, "-", "")} {
		l := NewLedger()
		ran(l, idA)
		ran(l, again)
		if r := l.Report(); r.DuplicateExecutions != 1 || r.Commands != 1 {
			t.Fatalf("%s after %s: %+v", again, idA, r)
		}
	}
}

// A command frame a fault lost is not excused by the end of the run either.
func TestDroppedCommandIsNotCutOffByTheRunEnd(t *testing.T) {
	l := NewLedger()
	completedRow(l)
	l.Dispatched("c1", dev)
	l.commandDropped("c1", dev)
	l.SetRunEnd(time.Now(), time.Minute)
	l.SetRow("c1", RowState{Status: "sent"})
	if r := l.Report(); r.Rows.CutOffByRunEnd != 0 || r.Open.NeverAccepted != 1 {
		t.Fatalf("rows %+v open %+v", r.Rows, r.Open)
	}
}
