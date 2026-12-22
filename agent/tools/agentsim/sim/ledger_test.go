package sim

import (
	"slices"
	"testing"
	"time"
)

const dev = "device-1"

func timedOutRow() RowState { return RowState{Status: "failed", TimedOut: true} }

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
	l.SetRow("c1", RowState{Status: "completed"}) // a completed row does not excuse it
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
	ran(l, "finished-completed")
	l.Delivered("refused-failed", dev)
	l.Dispatched("never-completed", dev) // the server says it got a result
	for _, id := range []string{"finished-timedout", "never-delivered", "accepted-only"} {
		l.SetRow(id, timedOutRow())
	}
	l.SetRow("finished-completed", RowState{Status: "completed"})
	l.SetRow("refused-failed", RowState{Status: "failed"})
	l.SetRow("never-completed", RowState{Status: "cancelled"})
	r := l.Report()
	if r.LostCommands == nil || *r.LostCommands != 2 {
		t.Fatalf("lost %v, want 2 (finished and never accepted; accepted-only is uncertain)", r.LostCommands)
	}
	if r.Rows.TimedOut != 3 || r.Rows.Completed != 1 || r.Rows.OtherTerminal != 2 {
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
	for _, id := range []string{"never", "lost-1", "lost-2", "unsure-1", "unsure-2", "unsure-3"} {
		l.SetRow(id, timedOutRow())
	}
	r := l.Report()
	want := CauseSplit{NeverAccepted: 1, ResultLost: 2, Uncertain: 3}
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
		"unknown dispatch":   func(l *Ledger) { l.setUnknownDispatches(1) },
		"join error":         func(l *Ledger) { l.setJoinError("boom") },
	} {
		l := NewLedger()
		ran(l, "c1")
		l.SetRow("c1", RowState{Status: "completed"})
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
	l.Dispatched("c1", dev)
	l.SetRow("c1", RowState{Status: "completed"})
	if r := l.Report(); r.Rows.CompletedNeverExecuted != 1 {
		t.Fatalf("rows %+v", r.Rows)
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
	l.SetRow("ok", RowState{Status: "completed"})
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
