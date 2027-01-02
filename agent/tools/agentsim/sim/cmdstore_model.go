package sim

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// The command store of one simulated agent, in memory: what the agent's durable
// store (command reconcile spec, §4) and its result files hold, and what it
// answers from them. The answer rules are held to the cases in
// internal/websocket/testdata/reconcile/answers, as the agent's answerer (W3c)
// will be.
//
// It survives a dropped socket and a restart, and is lost only by a reinstall.
// It also counts the bytes and flushes the real files would have cost.
//
// Not modelled, because no run reaches it: expiry by age or count, the line cap
// and its rotation, damage, and a disk that refuses a write (degraded and
// disownFails exist for the answer cases only).

type commandState string

const (
	stateAccepted commandState = "accepted"
	stateFinished commandState = "finished"
	stateAcked    commandState = "acked"
	stateDisowned commandState = "disowned"
)

// intakeDecision is what a delivered command leads to.
type intakeDecision int

const (
	intakeUntracked intakeDecision = iota // not a command the store records
	intakeRun                             // recorded as accepted; run it
	intakeDuplicate                       // running, or its result is acknowledged
	intakeReplay                          // finished: answer with the stored result
	intakeIgnored                         // disowned, or a re-send of an id not disowned for it
	intakeStale                           // delivered to a process that no longer exists
)

const interruptedCommandError = "agent restarted while command was running"

// Flushes per step, counted in the agent's store and result files on Unix. A
// replaced file costs two: the file and its directory.
const (
	fsyncsNewStore    = 7 // root directory, first log, header, reserve
	fsyncsReopen      = 5 // root directory, header with the new session, compacted log
	fsyncsReplaceFile = 2

	compactLogAt = 1 << 20
	logSuffix    = 10 // tab, 8 hex digits of checksum, newline
)

type storedCommand struct {
	id, typ     string // id in lower case; typ empty while disowned
	state       commandState
	disownedFor string
	// result is kept from the end of the command until the server acknowledges it.
	result      *agentws.CommandResult
	resultBytes int64
	readyAt     time.Time // when result was first stored
	order       uint64    // when it was stored, for the oldest-first replay
	line        int64     // bytes of the command's newest log line
	// openSince is the first reconnect that found the command unresolved.
	openSince time.Time
}

// commandStore is safe for concurrent use. Calls that carry a session are
// refused once another one has replaced it: a killed process cannot act.
type commandStore struct {
	mu       sync.Mutex
	storeID  string
	lineage  []string // oldest first; the last is the current session
	commands map[string]*storedCommand

	degraded, disownFails bool

	opened              time.Time
	seq                 uint64
	prologueBytes       int64
	logBytes, compactAt int64
	resultBytes         int64
	maxLog, maxResults  int64
	fsyncs, openFsyncs  uint64
	acceptedCount       uint64
	lostOpen            int // open at a reconnect, then lost with the store
}

func newCommandStore() *commandStore {
	s := &commandStore{opened: time.Now()}
	s.reset()
	return s
}

func newID() string { return uuid.NewString() }

// reset starts a new, empty store; the caller holds s.mu or owns s.
func (s *commandStore) reset() {
	s.storeID, s.lineage = newID(), []string{newID()}
	s.commands = map[string]*storedCommand{}
	s.seq, s.resultBytes = 0, 0
	s.prologueBytes = jsonSize(struct {
		V       int    `json:"v"`
		StoreID string `json:"storeId"`
		Seq     uint64 `json:"seq"`
		Up      int64  `json:"up"`
	}{1, s.storeID, 0, 0}) + logSuffix
	s.openLocked(fsyncsNewStore)
	s.setLog(s.prologueBytes)
}

func (s *commandStore) openLocked(fsyncs uint64) {
	s.fsyncs += fsyncs
	s.openFsyncs += fsyncs
}

// tracked reports whether the agent records the command: a server-tracked id
// and a type that is not bound to a session (heartbeat.journalable).
func tracked(id, typ string) bool { return isUUID(id) && !sessionBound(typ) }

func isUUID(id string) bool {
	_, err := uuid.Parse(id)
	return err == nil && len(id) == 36 // Parse also takes braces, a urn and no dashes
}

// sessionBound is heartbeat.isEphemeralCommand, which is unexported.
func sessionBound(typ string) bool {
	switch typ {
	case tools.CmdTerminalStart, tools.CmdTerminalData, tools.CmdTerminalResize, tools.CmdTerminalStop,
		tools.CmdStartDesktop, tools.CmdStopDesktop,
		tools.CmdDesktopStreamStart, tools.CmdDesktopStreamStop, tools.CmdDesktopInput, tools.CmdDesktopConfig,
		tools.CmdTunnelOpen, tools.CmdTunnelData, tools.CmdTunnelClose,
		tools.CmdHttpRequest:
		return true
	}
	return false
}

func (s *commandStore) currentLocked() string { return s.lineage[len(s.lineage)-1] }

func (s *commandStore) session() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.currentLocked()
}

// hello announces the store. Check SessionID: a restart may have replaced it.
func (s *commandStore) hello() agentws.ReconcileHello {
	s.mu.Lock()
	defer s.mu.Unlock()
	return agentws.ReconcileHello{
		Type: agentws.ReconcileHelloType, Protocol: agentws.ReconcileProtocol,
		StoreID: s.storeID, SessionID: s.currentLocked(), Lineage: slices.Clone(s.lineage), Degraded: s.degraded,
	}
}

// intake decides a delivered command and records it as accepted if it is to run.
func (s *commandStore) intake(session string, cmd agentws.Command) intakeDecision {
	s.mu.Lock()
	defer s.mu.Unlock()
	if session != s.currentLocked() {
		return intakeStale
	}
	if !tracked(cmd.ID, cmd.Type) {
		return intakeUntracked
	}
	id := strings.ToLower(cmd.ID)
	c := s.commands[id]
	switch {
	case c == nil && cmd.RedeliveryOf == "":
		c = &storedCommand{id: id}
		s.commands[id] = c
	case c == nil:
		return intakeIgnored
	case c.state == stateDisowned:
		if cmd.RedeliveryOf == "" || !strings.EqualFold(cmd.RedeliveryOf, c.disownedFor) {
			return intakeIgnored
		}
	case c.state == stateFinished && c.result != nil:
		return intakeReplay
	default:
		return intakeDuplicate
	}
	c.typ, c.state, c.disownedFor = cmd.Type, stateAccepted, ""
	s.acceptedCount++
	s.appendLocked(c)
	return intakeRun
}

// finish stores the terminal result of an accepted command until the server
// acknowledges it. It reports false for a command the store does not track.
func (s *commandStore) finish(res agentws.CommandResult) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.finishLocked(res)
}

func (s *commandStore) finishLocked(res agentws.CommandResult) bool {
	c := s.commands[strings.ToLower(res.CommandID)]
	if c == nil || c.state != stateAccepted {
		return false
	}
	c.state, c.result, c.readyAt = stateFinished, &res, time.Now()
	c.resultBytes = jsonSize(struct {
		EnqueuedAt time.Time             `json:"enqueuedAt"`
		Result     agentws.CommandResult `json:"result"`
	}{c.readyAt, res})
	s.resultBytes += c.resultBytes
	s.maxResults = max(s.maxResults, s.resultBytes)
	s.fsyncs += fsyncsReplaceFile
	s.appendLocked(c)
	c.order = s.seq
	return true
}

// result is the stored, unacknowledged result of id, or nil.
func (s *commandStore) result(id string) *agentws.CommandResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.commands[strings.ToLower(id)]; c != nil {
		return c.result
	}
	return nil
}

// ack deletes the stored result of id: the server has it, or does not want it.
// open is true if a reconnect had found the command unresolved, first at since.
func (s *commandStore) ack(session, id string) (since time.Time, open bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.commands[strings.ToLower(id)]
	if session != s.currentLocked() || c == nil || c.result == nil {
		return time.Time{}, false
	}
	s.dropResultLocked(c)
	c.state = stateAcked
	s.appendLocked(c)
	since, c.openSince = c.openSince, time.Time{}
	return since, !since.IsZero()
}

// reject moves a result the server will never accept out of the way. The
// command stays finished and unacknowledged.
func (s *commandStore) reject(session, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.commands[strings.ToLower(id)]; session == s.currentLocked() && c != nil && c.result != nil {
		s.dropResultLocked(c)
	}
}

func (s *commandStore) dropResultLocked(c *storedCommand) {
	s.resultBytes -= c.resultBytes
	c.result, c.resultBytes = nil, 0
}

// answer answers a reconcile request from the store alone. replays lists the
// commands whose stored result is owed again. A dead session gets no answer.
func (s *commandStore) answer(session string, req agentws.ReconcileRequest) (a *agentws.ReconcileAnswer, replays []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if session != s.currentLocked() {
		return nil, nil
	}
	a = &agentws.ReconcileAnswer{Type: agentws.ReconcileAnswerType, RequestID: req.RequestID, StoreID: s.storeID,
		Answers: make([]agentws.ReconcileAnswerItem, 0, len(req.Commands))}
	answered := map[string]bool{}
	for _, asked := range req.Commands {
		id := strings.ToLower(asked.ID)
		if answered[id] { // the server refuses a frame that names an id twice
			continue
		}
		answered[id] = true
		state := s.stateLocked(id, asked.Type, strings.ToLower(req.RequestID))
		if state == agentws.ReconcileFinished && s.commands[id].result != nil {
			replays = append(replays, id)
		}
		a.Answers = append(a.Answers, agentws.ReconcileAnswerItem{ID: asked.ID, State: state})
	}
	return a, replays
}

func (s *commandStore) stateLocked(id, typ, request string) agentws.ReconcileState {
	c := s.commands[id]
	switch {
	case !tracked(id, typ):
		return agentws.ReconcileIndeterminate
	case c != nil && c.state != stateDisowned:
		switch {
		case c.typ != typ:
			return agentws.ReconcileIndeterminate
		case c.state == stateAccepted:
			return agentws.ReconcileRunning
		}
		return agentws.ReconcileFinished
	case s.degraded, c != nil && c.disownedFor != request, c == nil && s.disownFails:
		return agentws.ReconcileIndeterminate
	}
	if c == nil {
		c = &storedCommand{id: id, state: stateDisowned, disownedFor: request}
		s.commands[id] = c
		s.appendLocked(c)
	}
	return agentws.ReconcileNeverAccepted
}

// restart opens the store in a new process: a new session at the end of the
// lineage, and a stored failure for every command that has no result.
func (s *commandStore) restart() (interrupted []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lineage = append(s.lineage, newID())
	if extra := len(s.lineage) - agentws.ReconcileLineageSessions; extra > 0 {
		s.lineage = s.lineage[extra:]
	}
	s.openLocked(fsyncsReopen)
	s.compactLocked()
	for id, c := range s.commands {
		if c.state == stateAccepted {
			interrupted = append(interrupted, id)
		}
	}
	slices.Sort(interrupted)
	for _, id := range interrupted {
		s.finishLocked(agentws.CommandResult{Type: "command_result", CommandID: id, Status: "failed", ExitCode: 1, Error: interruptedCommandError})
	}
	return interrupted
}

// reinstall loses the store and starts a new one. lost lists the commands that
// were taken on and not yet acknowledged.
func (s *commandStore) reinstall() (lost []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, c := range s.commands {
		if c.state == stateAccepted || c.state == stateFinished {
			lost = append(lost, id)
		}
		if !c.openSince.IsZero() {
			s.lostOpen++
		}
	}
	s.reset()
	return lost
}

// unacknowledged lists the commands with a stored result, oldest first.
func (s *commandStore) unacknowledged() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	owed := slices.Collect(maps.Values(s.commands))
	owed = slices.DeleteFunc(owed, func(c *storedCommand) bool { return c.result == nil })
	slices.SortFunc(owed, func(a, b *storedCommand) int { return int(a.order) - int(b.order) })
	ids := make([]string, len(owed))
	for i, c := range owed {
		ids[i] = c.id
	}
	return ids
}

// openAtReconnect marks every unresolved command as open since at, unless an
// earlier reconnect already did.
func (s *commandStore) openAtReconnect(at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.commands {
		if c.openSince.IsZero() && (c.state == stateAccepted || c.result != nil) {
			c.openSince = at
		}
	}
}

// openSince marks one command as open since at. The server asked about it, so
// it was unresolved although the store may only now list it.
func (s *commandStore) openSince(id string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.commands[strings.ToLower(id)]; c != nil && c.openSince.IsZero() && c.state != stateAcked {
		c.openSince = at
	}
}

// heldResult is a result the agent still owed the server when its run ended.
type heldResult struct {
	id      string
	readyAt time.Time
}

// close reports what is left at the end of the run.
func (s *commandStore) close() (held []heldResult, unresolved int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	unresolved = s.lostOpen
	for id, c := range s.commands {
		if c.result != nil {
			held = append(held, heldResult{id, c.readyAt})
		}
		if !c.openSince.IsZero() {
			unresolved++
		}
	}
	return held, unresolved
}

func (s *commandStore) use() StoreUse {
	s.mu.Lock()
	defer s.mu.Unlock()
	return StoreUse{LogBytes: s.maxLog, ResultBytes: s.maxResults, Fsyncs: s.fsyncs, OpenFsyncs: s.openFsyncs, Commands: s.acceptedCount}
}

// appendLocked counts the log line that records c's state.
func (s *commandStore) appendLocked(c *storedCommand) {
	s.seq++
	line := struct { // cmdstore's log record
		V           int          `json:"v"`
		Seq         uint64       `json:"seq"`
		ID          string       `json:"id"`
		Type        string       `json:"type"`
		State       commandState `json:"state"`
		DisownedFor string       `json:"request,omitempty"`
		At          int64        `json:"at,omitempty"`
		Up          int64        `json:"up"`
	}{V: 1, Seq: s.seq, ID: c.id, Type: c.typ, State: c.state, DisownedFor: c.disownedFor, Up: time.Since(s.opened).Milliseconds()}
	if c.state == stateAcked {
		line.At = time.Now().UnixMilli()
	}
	c.line = jsonSize(line) + logSuffix
	s.fsyncs++
	s.logBytes += c.line
	s.maxLog = max(s.maxLog, s.logBytes)
	if s.logBytes > s.compactAt {
		s.compactLocked()
		s.fsyncs += fsyncsReplaceFile
	}
}

// compactLocked rewrites the log with one line per command.
func (s *commandStore) compactLocked() {
	size := s.prologueBytes
	for _, c := range s.commands {
		size += c.line
	}
	s.setLog(size)
}

// setLog starts a log of size bytes. It is rewritten once it has doubled.
func (s *commandStore) setLog(size int64) {
	s.logBytes, s.compactAt = size, max(compactLogAt, 2*size)
	s.maxLog = max(s.maxLog, size)
}

func jsonSize(v any) int64 {
	data, _ := json.Marshal(v) // plain structs: cannot fail
	return int64(len(data))
}
