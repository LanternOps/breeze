package sim

import (
	"slices"
	"strings"
	"sync"
	"time"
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
//   - Cut off: work the run itself ended (the agents stopped holding it, or
//     before anyone could claim it). Excluded from losses and counted.
//   - Conclusive: the run delivered something, queued commands to the end, and
//     every command it knows of has a final row that agrees with what the agent
//     did (no failed row behind a finished command). Without that no loss total
//     is reported, because unknown is not zero.

// maxReportedIDs bounds the duplicate-execution ids kept in the report.
const maxReportedIDs = 20

// rowlessPrefixes are command ids the server keeps no row for.
var rowlessPrefixes = []string{"term-", "tun-", "mon-", "snmp-", "dev-push-"}

func rowless(id string) bool {
	return slices.ContainsFunc(rowlessPrefixes, func(p string) bool { return strings.HasPrefix(id, p) })
}

// RowState is one server command row as the run read it.
type RowState struct {
	Status   string // device_commands.status
	TimedOut bool   // the server ended it by timeout (result.timedOutBy)
}

type ledgerEntry struct {
	deviceID                   string
	deliveries, executions     int
	accepted, finished         bool
	row                        *RowState
	rowNotFound, rowUnreadable bool
	dispatched, cut            bool
	dispatchedAt               time.Time
}

// Ledger is safe for concurrent use.
type Ledger struct {
	mu      sync.Mutex
	entries map[string]*ledgerEntry

	commandsDropped, resultsDropped, kills uint64

	runEnd            time.Time
	claimGrace        time.Duration
	unknownDispatches uint64
	joinError         string
	commanderError    string
	beats             map[string]time.Time // deviceId -> last answered heartbeat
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
func (l *Ledger) Dispatched(id, deviceID string) { l.dispatchedAt(id, deviceID, time.Now()) }

func (l *Ledger) dispatchedAt(id, deviceID string, at time.Time) {
	l.update(id, func(e *ledgerEntry) { e.deviceID, e.dispatched, e.dispatchedAt = deviceID, true, at })
}

// SetRunEnd says when the agents stopped. claimGrace is how long a queued
// command may wait for an agent to claim it (two heartbeats).
func (l *Ledger) SetRunEnd(end time.Time, claimGrace time.Duration) {
	l.mu.Lock()
	l.runEnd, l.claimGrace = end, claimGrace
	l.mu.Unlock()
}

// Heartbeat notes that deviceID's agent sent a heartbeat at sent and the server
// answered it.
func (l *Ledger) Heartbeat(deviceID string, sent time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.beats == nil {
		l.beats = map[string]time.Time{}
	}
	if sent.After(l.beats[deviceID]) {
		l.beats[deviceID] = sent
	}
}

// setCommanderError records that the commander stopped queueing early.
func (l *Ledger) setCommanderError(msg string) {
	l.mu.Lock()
	l.commanderError = msg
	l.mu.Unlock()
}

// cutOff marks a command an agent still held when the run ended.
func (l *Ledger) cutOff(id string) { l.update(id, func(e *ledgerEntry) { e.cut = true }) }

func (l *Ledger) setUnknownDispatches(n uint64) {
	l.mu.Lock()
	l.unknownDispatches = n
	l.mu.Unlock()
}

func (l *Ledger) setJoinError(msg string) {
	l.mu.Lock()
	l.joinError = msg
	l.mu.Unlock()
}

func (l *Ledger) has(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, ok := l.entries[id]
	return ok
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

// SetRow records id's server row. A command no agent ever received is cut off
// when the run's end explains that: still pending, queued within two heartbeats
// of the end and with no heartbeat from its agent since; or sent within seconds
// of the end, its claim never read.
func (l *Ledger) SetRow(id string, row RowState) {
	l.update(id, func(e *ledgerEntry) {
		if e.row == nil && e.dispatched && e.deliveries == 0 && !l.runEnd.IsZero() {
			age := l.runEnd.Sub(e.dispatchedAt)
			if (row.Status == "pending" && age < l.claimGrace && !l.beats[e.deviceID].After(e.dispatchedAt)) ||
				(row.Status == "sent" && age < min(l.claimGrace, 5*time.Second)) {
				e.cut = true
			}
		}
		e.row, e.rowNotFound, e.rowUnreadable = &row, false, false
	})
}

// rowMissing records a row the server answered 404 for (notFound) or that could
// not be read. A 404 for a command the run queued is a failed read, not a
// rowless command. An earlier successful read is kept.
func (l *Ledger) rowMissing(id string, notFound bool) {
	l.update(id, func(e *ledgerEntry) {
		if e.row == nil {
			e.rowNotFound = notFound && !e.dispatched
			e.rowUnreadable = !e.rowNotFound
		}
	})
}

func (e *ledgerEntry) open() bool {
	return e.row != nil && (e.row.Status == "sent" || e.row.Status == "pending") && !e.row.TimedOut
}

// joinTargets lists the commands whose row is still to be read or still open,
// and reports whether any is only unread (worth retrying without waiting).
func (l *Ledger) joinTargets() (targets map[string]string, unread bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	targets = map[string]string{}
	for id, e := range l.entries {
		if e.deviceID == "" || rowless(id) || e.cut || e.rowNotFound {
			continue
		}
		if e.row == nil || e.open() {
			targets[id] = e.deviceID
			unread = unread || e.row == nil
		}
	}
	return targets, unread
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
	Read       uint64 `json:"read"`
	NotFound   uint64 `json:"notFound"` // delivered ids with no row (rowless command types)
	Unreadable uint64 `json:"unreadable"`
	Completed  uint64 `json:"completed"`
	// CompletedNeverExecuted: the server holds a result the ledger never saw run.
	CompletedNeverExecuted uint64 `json:"completedNeverExecuted"`
	TimedOut               uint64 `json:"timedOut"`
	OtherTerminal          uint64 `json:"otherTerminal"`
	OpenSent               uint64 `json:"openSent"` // still sent or pending
	CutOffByRunEnd         uint64 `json:"cutOffByRunEnd"`
	FailedAfterFinish      uint64 `json:"failedAfterFinish"`
}

type LedgerFaults struct {
	CommandsDropped uint64 `json:"commandsDropped"`
	ResultsDropped  uint64 `json:"resultsDropped"`
	Kills           uint64 `json:"kills"`
}

// LedgerReport is the report's ledger section. LostCommands is present only when
// Conclusive; Losses and Open (lower bounds until then) only when a row was read.
type LedgerReport struct {
	Commands              uint64       `json:"commands"`
	Deliveries            uint64       `json:"deliveries"`
	Executions            uint64       `json:"executions"`
	DuplicateExecutions   uint64       `json:"duplicateExecutions"`
	DuplicateExecutionIDs []string     `json:"duplicateExecutionIds,omitempty"`
	TransportDuplicates   uint64       `json:"transportDuplicates"`
	Rows                  LedgerRows   `json:"rows"`
	UnknownDispatches     uint64       `json:"unknownDispatches"` // queued or not, id unknown
	Conclusive            bool         `json:"conclusive"`
	LostCommands          *uint64      `json:"lostCommands,omitempty"`
	Losses                *CauseSplit  `json:"losses,omitempty"`
	Open                  *CauseSplit  `json:"open,omitempty"`
	Faults                LedgerFaults `json:"faults"`
	JoinError             string       `json:"joinError,omitempty"`
	CommanderError        string       `json:"commanderError,omitempty"`
}

// Report classifies every command seen so far.
func (l *Ledger) Report() *LedgerReport {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := &LedgerReport{Faults: LedgerFaults{CommandsDropped: l.commandsDropped, ResultsDropped: l.resultsDropped, Kills: l.kills}}
	r.UnknownDispatches, r.JoinError, r.CommanderError = l.unknownDispatches, l.joinError, l.commanderError
	var losses, open CauseSplit
	unresolved := false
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
		if e.cut {
			r.Rows.CutOffByRunEnd++
			continue
		}
		switch {
		case e.rowNotFound:
			r.Rows.NotFound++
		case e.rowUnreadable:
			r.Rows.Unreadable++
		}
		if e.row == nil {
			unresolved = unresolved || (!e.rowNotFound && !rowless(id))
			continue
		}
		r.Rows.Read++
		switch {
		case e.row.TimedOut:
			r.Rows.TimedOut++
			losses.add(e)
		case e.row.Status == "completed":
			r.Rows.Completed++
			if e.executions == 0 {
				r.Rows.CompletedNeverExecuted++
			}
		case e.row.Status == "failed" && e.finished:
			r.Rows.FailedAfterFinish++
		case e.open():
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
		r.Losses, r.Open = &losses, &open
		r.Conclusive = !unresolved && r.Deliveries > 0 && r.Rows.OpenSent == 0 && r.Rows.FailedAfterFinish == 0 &&
			r.UnknownDispatches == 0 && r.JoinError == "" && r.CommanderError == ""
	}
	if r.Conclusive {
		lost := losses.NeverAccepted + losses.ResultLost
		r.LostCommands = &lost
	}
	return r
}
