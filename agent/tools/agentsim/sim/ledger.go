package sim

import (
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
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
//   - Lost: the server timed the row out although the agent had a result for it
//     (result lost; a failure it reports for an interrupted or refused command
//     counts) or never accepted it. A row timed out after acceptance with no
//     result is uncertain: neither lost nor a pass. Only a lost store explains
//     one, so any other makes the run inconclusive.
//   - After reinstall: losses an injected reinstall may explain: the agent held
//     the command when its store was lost, or never accepted it and it was queued
//     before that. They stay in the totals.
//   - Cut off: work the run itself ended (the agents stopped holding it, or
//     before anyone could claim it). Excluded from losses and counted.
//   - Conclusive: the run delivered something, queued commands to the end, and
//     the final row of every command it knows of is explained by what the agent
//     did: a timeout, the very result the agent had, or "not received" for one
//     the agent answered never_accepted for. The ledger never takes the server's
//     word for an outcome. Without that no loss total is reported, because
//     unknown is not zero.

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
	// Result and Error are what the server recorded: result.status, result.error.
	Result, Error string
}

// notReceived is the recorded result of a command the server ended early,
// because the agent proved it never accepted it.
const notReceived = "not_received"

type ledgerEntry struct {
	deviceID                   string
	deliveries, executions     int
	accepted                   bool
	result, resultError        string // the terminal result the agent has; "" = none
	disowned                   bool   // the agent answered never_accepted
	storeLost, held, dropped   bool
	row                        *RowState
	rowNotFound, rowUnreadable bool
	dispatched, cut            bool
	dispatchedAt               time.Time
}

// Ledger is safe for concurrent use.
type Ledger struct {
	mu      sync.Mutex
	entries map[string]*ledgerEntry

	commandsDropped, resultsDropped, kills, reinstalls uint64

	reinstalled map[string]time.Time // deviceId -> last injected reinstall

	runEnd            time.Time
	claimGrace        time.Duration
	unknownDispatches uint64
	unfoundDispatches uint64
	joinError         string
	commanderError    string
	beats             map[string]time.Time // deviceId -> last answered heartbeat
}

func NewLedger() *Ledger { return &Ledger{entries: map[string]*ledgerEntry{}} }

// canonicalID is the one spelling the ledger keeps: two spellings of a UUID are
// one command to the server.
func canonicalID(id string) string {
	if parsed, err := uuid.Parse(id); err == nil {
		return parsed.String()
	}
	return id
}

// entry returns id's record, creating it; the caller holds l.mu.
func (l *Ledger) entry(id string) *ledgerEntry {
	id = canonicalID(id)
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
// answered it, with whatever status: it could have handed over what waited.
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

func (l *Ledger) setUnknownDispatches(unknown, unfound uint64) {
	l.mu.Lock()
	l.unknownDispatches, l.unfoundDispatches = unknown, unfound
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
	_, ok := l.entries[canonicalID(id)]
	return ok
}

// isDispatched reports whether id is known as a command the run queued.
func (l *Ledger) isDispatched(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	e, ok := l.entries[canonicalID(id)]
	return ok && e.dispatched
}

func (l *Ledger) Delivered(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID; e.deliveries++ })
}

func (l *Ledger) Accepted(id string) { l.update(id, func(e *ledgerEntry) { e.accepted = true }) }

func (l *Ledger) ExecutionStarted(id string) {
	l.update(id, func(e *ledgerEntry) { e.accepted = true; e.executions++ })
}

func (l *Ledger) ExecutionFinished(id string) { l.ResultStored(id, "completed", "") }

// ResultStored notes the terminal result the agent has for id.
func (l *Ledger) ResultStored(id, status, errText string) {
	l.update(id, func(e *ledgerEntry) { e.result, e.resultError = status, errText })
}

// Disowned notes that the agent answered never_accepted for id.
func (l *Ledger) Disowned(id string) { l.update(id, func(e *ledgerEntry) { e.disowned = true }) }

// undelivered notes a command the server handed to a process that no longer
// exists, so its row is joined although no delivery reached the agent.
func (l *Ledger) undelivered(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID })
}

// storesLost notes a reinstall of deviceID's agent. held are the commands it
// had taken on and that the server had not acknowledged.
func (l *Ledger) storesLost(deviceID string, held []string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.reinstalled == nil {
		l.reinstalled = map[string]time.Time{}
	}
	l.reinstalls++
	l.reinstalled[deviceID] = time.Now()
	for _, id := range held {
		l.entry(id).storeLost = true
	}
}

// heldAtRunEnd marks a result the agent still owed the server at the end. It is
// cut off only if it was too new to have arrived and no fault had lost it.
func (l *Ledger) heldAtRunEnd(id string, tooNew bool) {
	l.update(id, func(e *ledgerEntry) { e.held, e.cut = true, e.cut || (tooNew && !e.dropped) })
}

// dispatchedBefore reports whether the run queued id before t.
func (l *Ledger) dispatchedBefore(id string, t time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	e, ok := l.entries[canonicalID(id)]
	return ok && e.dispatched && e.dispatchedAt.Before(t)
}

// commandDropped counts an injected loss of a command frame. The id is kept, so
// the row is joined although no delivery reached the agent, and the run's end
// does not excuse it.
func (l *Ledger) commandDropped(id, deviceID string) {
	l.update(id, func(e *ledgerEntry) { e.deviceID = deviceID; e.dropped = true; l.commandsDropped++ })
}

// resultDropped counts an injected loss of a result. The run's end does not
// excuse it: see heldAtRunEnd.
func (l *Ledger) resultDropped(id string) {
	l.update(id, func(e *ledgerEntry) { e.dropped = true; l.resultsDropped++ })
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
	if e, ok := l.entries[canonicalID(id)]; ok {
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
				(row.Status == "sent" && !e.dropped && age < min(l.claimGrace, 5*time.Second)) {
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
	// AfterReinstall is how many of the three an injected reinstall may explain.
	AfterReinstall uint64 `json:"afterReinstall"`
}

func (c *CauseSplit) add(e *ledgerEntry, reinstalled time.Time) {
	if e.storeLost || (e.dispatched && !e.accepted && e.dispatchedAt.Before(reinstalled)) {
		c.AfterReinstall++
	}
	switch {
	case e.result != "":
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
	// CompletedUnproven: the agent did not finish the command, or the row holds
	// no completed result. CompletedNeverExecuted: the ledger never saw it run.
	CompletedUnproven      uint64 `json:"completedUnproven"`
	CompletedNeverExecuted uint64 `json:"completedNeverExecuted"`
	TimedOut               uint64 `json:"timedOut"`
	// FailedAsReported: the row holds the failure the agent reported (interrupted
	// by a restart, queue full).
	FailedAsReported uint64 `json:"failedAsReported"`
	// NotReceived: ended early by the server as never accepted. Unproven: the
	// agent accepted the command, or never answered never_accepted for it.
	NotReceived         uint64 `json:"notReceived"`
	NotReceivedUnproven uint64 `json:"notReceivedUnproven"`
	// OtherTerminal: ended in a way nothing the agent did explains.
	OtherTerminal     uint64 `json:"otherTerminal"`
	OpenSent          uint64 `json:"openSent"` // still sent or pending
	CutOffByRunEnd    uint64 `json:"cutOffByRunEnd"`
	FailedAfterFinish uint64 `json:"failedAfterFinish"`
	// HeldAtRunEnd: not completed, and the agent still had the result.
	HeldAtRunEnd uint64 `json:"heldAtRunEnd"`
}

type LedgerFaults struct {
	CommandsDropped uint64 `json:"commandsDropped"`
	ResultsDropped  uint64 `json:"resultsDropped"`
	Kills           uint64 `json:"kills"`      // agent restarts, reinstalls included
	Reinstalls      uint64 `json:"reinstalls"` // restarts that also lost the command store
}

// LedgerReport is the report's ledger section. LostCommands is present only when
// Conclusive; Losses and Open (lower bounds until then) only when a row was read.
type LedgerReport struct {
	Commands              uint64     `json:"commands"`
	Deliveries            uint64     `json:"deliveries"`
	Executions            uint64     `json:"executions"`
	DuplicateExecutions   uint64     `json:"duplicateExecutions"`
	DuplicateExecutionIDs []string   `json:"duplicateExecutionIds,omitempty"`
	TransportDuplicates   uint64     `json:"transportDuplicates"`
	Rows                  LedgerRows `json:"rows"`
	UnknownDispatches     uint64     `json:"unknownDispatches"` // queued or not, id unknown
	// UnfoundDispatches: no usable answer (none, a 5xx, a 2xx without an id), and
	// the server's list has no such command. It was never created, or the server
	// hides it: compare them with the time the API was down.
	UnfoundDispatches uint64       `json:"unfoundDispatches"`
	Conclusive        bool         `json:"conclusive"`
	LostCommands      *uint64      `json:"lostCommands,omitempty"`
	Losses            *CauseSplit  `json:"losses,omitempty"`
	Open              *CauseSplit  `json:"open,omitempty"`
	Faults            LedgerFaults `json:"faults"`
	JoinError         string       `json:"joinError,omitempty"`
	CommanderError    string       `json:"commanderError,omitempty"`
}

// Report classifies every command seen so far.
func (l *Ledger) Report() *LedgerReport {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := &LedgerReport{Faults: LedgerFaults{CommandsDropped: l.commandsDropped, ResultsDropped: l.resultsDropped, Kills: l.kills, Reinstalls: l.reinstalls}}
	r.UnfoundDispatches = l.unfoundDispatches
	r.UnknownDispatches, r.JoinError, r.CommanderError = l.unknownDispatches, l.joinError, l.commanderError
	var losses, open CauseSplit
	unresolved := false
	var unexplained uint64 // uncertain with no lost store behind it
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
		if e.held && e.row.Status != "completed" {
			r.Rows.HeldAtRunEnd++
		}
		switch {
		case e.row.TimedOut:
			r.Rows.TimedOut++
			losses.add(e, l.reinstalled[e.deviceID])
			if e.accepted && e.result == "" && !e.storeLost {
				unexplained++
			}
		case e.row.Status == "completed":
			r.Rows.Completed++
			if e.executions == 0 {
				r.Rows.CompletedNeverExecuted++
			}
			if e.result != "completed" || e.row.Result != "completed" {
				r.Rows.CompletedUnproven++
			}
		case e.open():
			r.Rows.OpenSent++
			open.add(e, l.reinstalled[e.deviceID])
		case e.row.Status == "failed" && e.row.Result == notReceived:
			r.Rows.NotReceived++
			if e.accepted || !e.disowned {
				r.Rows.NotReceivedUnproven++
			}
		case e.result == "completed":
			r.Rows.FailedAfterFinish++
		case e.row.Status == "failed" && e.result == "failed" && e.row.Result == "failed" && e.row.Error == e.resultError:
			r.Rows.FailedAsReported++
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
		r.Conclusive = !unresolved && r.Deliveries > 0 && r.Rows.OpenSent == 0 && unexplained == 0 &&
			r.Rows.FailedAfterFinish == 0 && r.Rows.CompletedUnproven == 0 && r.Rows.NotReceivedUnproven == 0 && r.Rows.OtherTerminal == 0 &&
			r.UnknownDispatches == 0 && r.JoinError == "" && r.CommanderError == ""
	}
	if r.Conclusive {
		lost := losses.NeverAccepted + losses.ResultLost
		r.LostCommands = &lost
	}
	return r
}
