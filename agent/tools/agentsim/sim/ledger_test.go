package sim

import (
	"slices"
	"testing"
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
	ran(l, "finished-failed")
	l.Dispatched("never-completed", dev) // the server says it got a result
	for _, id := range []string{"finished-timedout", "never-delivered", "accepted-only"} {
		l.SetRow(id, timedOutRow())
	}
	l.SetRow("finished-completed", RowState{Status: "completed"})
	l.SetRow("finished-failed", RowState{Status: "failed"})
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
// cause too, so they are not read as "no loss".
func TestRowsStillOpenAreSplitByCauseAndNotCountedLost(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	l.Dispatched("c2", dev)
	l.SetRow("c1", RowState{Status: "sent"})
	l.SetRow("c2", RowState{Status: "sent"})
	r := l.Report()
	if *r.LostCommands != 0 || *r.Open != (CauseSplit{NeverAccepted: 1, ResultLost: 1}) || r.Rows.OpenSent != 2 {
		t.Fatalf("lost %d open %+v rows %+v", *r.LostCommands, r.Open, r.Rows)
	}
}

// A row nobody claimed when the agents stopped is the run ending, not a loss,
// even if the server later times it out.
func TestRowPendingAtRunEndIsNotALoss(t *testing.T) {
	l := NewLedger()
	l.Dispatched("c1", dev)
	l.SetRow("c1", RowState{Status: "pending"})
	l.SetRow("c1", timedOutRow())
	r := l.Report()
	if *r.LostCommands != 0 || r.Rows.PendingAtRunEnd != 1 || r.Rows.TimedOut != 0 {
		t.Fatalf("lost %d rows %+v", *r.LostCommands, r.Rows)
	}
}

// Without the server's row status, losses are unknown, never zero.
func TestLossesAreAbsentWhenNoRowWasRead(t *testing.T) {
	l := NewLedger()
	ran(l, "c1")
	r := l.Report()
	if r.LostCommands != nil || r.Losses != nil || r.Open != nil {
		t.Fatalf("losses reported without any row status: %+v", r)
	}
}
