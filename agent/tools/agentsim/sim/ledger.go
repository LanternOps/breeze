package sim

import (
	"slices"
	"sync"
)

// The execution ledger is the oracle for "a command runs at most once and is
// never lost" (command reconcile spec §9.3). It lives outside the simulated
// agents, so it survives a simulated kill that wipes an agent's memory.
//
//   - Delivery: a command frame or heartbeat entry reached the agent.
//   - Accepted: the agent took it past dedupe into its queue.
//   - Execution: the agent started running it. Counted at the start, because a
//     command killed part way through may already have had its effect.
//   - Duplicate execution: more than one execution of one id, whatever the
//     server row says.
//   - Transport duplicate: more deliveries than executions (of at least one):
//     the transport repeated itself and the agent did not run it again.
//   - Lost: the server timed the row out although the agent finished the command
//     (result lost) or never accepted it. A row timed out after acceptance with
//     no finished execution is uncertain: reported, neither lost nor a pass.

// maxReportedIDs bounds the duplicate-execution ids kept in the report.
const maxReportedIDs = 20

// RowState is one server command row as the run read it.
type RowState struct {
	Status   string // device_commands.status
	TimedOut bool   // the server ended it by timeout (result.timedOutBy)
}

type ledgerEntry struct {
	deviceID                     string
	deliveries, executions       int
	accepted, finished           bool
	row                          *RowState
	pendingAtRunEnd, rowNotFound bool
	rowUnreadable                bool
}

// Ledger is safe for concurrent use.
type Ledger struct {
	mu      sync.Mutex
	entries map[string]*ledgerEntry

	commandsDropped, resultsDropped, kills uint64
}

func NewLedger() *Ledger { return &Ledger{entries: map[string]*ledgerEntry{}} }

// entry returns id's record, creating it; the caller holds l.mu.
func (l *Ledger) entry(id string) *ledgerEntry {
	e, ok := l.entries[id]
	if !ok {
		e = &ledgerEntry{}
		l.entries[id] = e
	}
	return e
}

func (l *Ledger) update(id string, f func(*ledgerEntry)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	f(l.entry(id))
}

// Dispatched notes a command the run itself queued, so it is joined even if no
// agent ever sees it.
func (l *Ledger) Dispatched(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID })
}

func (l *Ledger) Delivered(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID; e.deliveries++ })
}

func (l *Ledger) Accepted(id string) { l.update(id, func(e *ledgerEntry) { e.accepted = true }) }

func (l *Ledger) ExecutionStarted(id string) {
	l.update(id, func(e *ledgerEntry) { e.accepted = true; e.executions++ })
}

func (l *Ledger) ExecutionFinished(id string) {
	l.update(id, func(e *ledgerEntry) { e.finished = true })
}

// commandDropped counts an injected loss of a command frame. The id is kept, so
// the row is joined although no delivery reached the agent.
func (l *Ledger) commandDropped(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID; l.commandsDropped++ })
}

func (l *Ledger) resultDropped() {
	l.mu.Lock()
	l.resultsDropped++
	l.mu.Unlock()
}

func (l *Ledger) killed() {
	l.mu.Lock()
	l.kills++
	l.mu.Unlock()
}

// Counts is id's deliveries and executions.
func (l *Ledger) Counts(id string) (deliveries, executions int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e, ok := l.entries[id]; ok {
		return e.deliveries, e.executions
	}
	return 0, 0
}

// SetRow records id's server row. A row first seen pending was never claimed
// before the agents stopped: it is excluded from losses, whatever it becomes.
func (l *Ledger) SetRow(id string, row RowState) {
	l.update(id, func(e *ledgerEntry) {
		if e.row == nil && row.Status == "pending" {
			e.pendingAtRunEnd = true
		}
		e.row, e.rowNotFound, e.rowUnreadable = &row, false, false
	})
}

// rowMissing records a row the server answered 404 for (notFound) or that could
// not be read. An earlier successful read is kept.
func (l *Ledger) rowMissing(id string, notFound bool) {
	l.update(id, func(e *ledgerEntry) {
		if e.row == nil {
			e.rowNotFound, e.rowUnreadable = notFound, !notFound
		}
	})
}

// joinTargets lists the commands whose row is still to be read: all with a known
// device on the first pass, only those still sent after it.
func (l *Ledger) joinTargets(first bool) map[string]string {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]string{}
	for id, e := range l.entries {
		if e.deviceID != "" && (first || (e.row != nil && !e.pendingAtRunEnd && e.row.Status == "sent")) {
			out[id] = e.deviceID
		}
	}
	return out
}

// CauseSplit splits rows that ended (or are still) without a server result.
type CauseSplit struct {
	NeverAccepted uint64 `json:"neverAccepted"`
	ResultLost    uint64 `json:"resultLost"`
	Uncertain     uint64 `json:"uncertain"`
}

func (c *CauseSplit) add(e *ledgerEntry) {
	switch {
	case e.finished:
		c.ResultLost++
	case e.accepted:
		c.Uncertain++
	default:
		c.NeverAccepted++
	}
}

type LedgerRows struct {
	Read            uint64 `json:"read"`
	NotFound        uint64 `json:"notFound"` // no row: rowless command types, or not visible to the admin
	Unreadable      uint64 `json:"unreadable"`
	Completed       uint64 `json:"completed"`
	TimedOut        uint64 `json:"timedOut"`
	OtherTerminal   uint64 `json:"otherTerminal"`
	OpenSent        uint64 `json:"openSent"`
	PendingAtRunEnd uint64 `json:"pendingAtRunEnd"`
}

type LedgerFaults struct {
	CommandsDropped uint64 `json:"commandsDropped"`
	ResultsDropped  uint64 `json:"resultsDropped"`
	Kills           uint64 `json:"kills"`
}

// LedgerReport is the report's ledger section. LostCommands, Losses and Open are
// absent when no server row was read: unknown is not zero.
type LedgerReport struct {
	Commands              uint64       `json:"commands"`
	Deliveries            uint64       `json:"deliveries"`
	Executions            uint64       `json:"executions"`
	DuplicateExecutions   uint64       `json:"duplicateExecutions"`
	DuplicateExecutionIDs []string     `json:"duplicateExecutionIds,omitempty"`
	TransportDuplicates   uint64       `json:"transportDuplicates"`
	Rows                  LedgerRows   `json:"rows"`
	LostCommands          *uint64      `json:"lostCommands,omitempty"`
	Losses                *CauseSplit  `json:"losses,omitempty"`
	Open                  *CauseSplit  `json:"open,omitempty"`
	Faults                LedgerFaults `json:"faults"`
	JoinError             string       `json:"joinError,omitempty"`
}

// Report classifies every command seen so far.
func (l *Ledger) Report() *LedgerReport {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := &LedgerReport{Faults: LedgerFaults{CommandsDropped: l.commandsDropped, ResultsDropped: l.resultsDropped, Kills: l.kills}}
	var losses, open CauseSplit
	for id, e := range l.entries {
		r.Commands++
		r.Deliveries += uint64(e.deliveries)
		r.Executions += uint64(e.executions)
		if e.executions > 1 {
			r.DuplicateExecutions++
			r.DuplicateExecutionIDs = append(r.DuplicateExecutionIDs, id)
		}
		if e.deliveries > max(e.executions, 1) {
			r.TransportDuplicates++
		}
		switch {
		case e.rowNotFound:
			r.Rows.NotFound++
		case e.rowUnreadable:
			r.Rows.Unreadable++
		}
		if e.row == nil {
			continue
		}
		r.Rows.Read++
		switch {
		case e.pendingAtRunEnd:
			r.Rows.PendingAtRunEnd++
		case e.row.TimedOut:
			r.Rows.TimedOut++
			losses.add(e)
		case e.row.Status == "completed":
			r.Rows.Completed++
		case e.row.Status == "sent" || e.row.Status == "pending":
			r.Rows.OpenSent++
			open.add(e)
		default:
			r.Rows.OtherTerminal++
		}
	}
	slices.Sort(r.DuplicateExecutionIDs)
	if len(r.DuplicateExecutionIDs) > maxReportedIDs {
		r.DuplicateExecutionIDs = r.DuplicateExecutionIDs[:maxReportedIDs]
	}
	if r.Rows.Read > 0 {
		lost := losses.NeverAccepted + losses.ResultLost
		r.LostCommands, r.Losses, r.Open = &lost, &losses, &open
	}
	return r
}
