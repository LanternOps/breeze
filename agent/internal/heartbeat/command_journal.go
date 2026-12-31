package heartbeat

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/offload"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// interruptedCommandError is the error carried by the synthetic failed result
// a restarted agent reports for a command that was still running when the
// previous process died (#8296).
const interruptedCommandError = "agent restarted while command was running"

// commandJournalDirName is the journal's subdirectory under the outbox root.
// A subdirectory, not files beside the outbox's own, because the outbox globs
// "*.json" directly under its root and would otherwise flush journal entries
// as results.
const commandJournalDirName = "inflight"

// interruptedResultBodies lets a command type supply the stdout of its
// synthetic interrupted result. Registered in init() only; read-only after.
var interruptedResultBodies = map[string]func(commandID string) (string, bool){}

// deferredResults lets a command type keep its journal entry unreported at
// start because its work is still going on outside the agent (oem_update_run:
// a vendor tool that outlived the agent, #14541). The owner reports it later
// with RecoverOne. An agent stop sends nothing for a started command of these
// types either (keepResultAtStop, #14818). Registered in init() only;
// read-only after.
var deferredResults = map[string]func(commandID string) bool{}

func resultDeferred(entry commandJournalEntry) bool {
	fn, ok := deferredResults[entry.Type]
	return ok && fn(entry.CommandID)
}

func interruptedResultBody(entry commandJournalEntry) (string, bool) {
	fn, ok := interruptedResultBodies[entry.Type]
	if !ok {
		return "", false
	}
	return fn(entry.CommandID)
}

// commandJournalEntry is the on-disk record of one executing command.
type commandJournalEntry struct {
	CommandID string    `json:"commandId"`
	Type      string    `json:"type"`
	StartedAt time.Time `json:"startedAt"`
	// AgentID is the enrolment that ran it; empty in an older release's entry.
	AgentID string `json:"agentId,omitempty"`
}

// commandJournal records which server-tracked commands this process is
// executing, one small file per command, so a restart can tell which of them
// died without a result.
//
// With a command store (#14621) the store's record comes first: it says
// "accepted" from before the command is queued until its result is stored
// (Stored), and Recover reports from both. The file stays, because it is there
// when the store is not: for a start that cannot open the store, for a command
// the store could not record, and for an older release after a downgrade.
//
// Why it exists (#8296): a command that is still running when the agent stops
// — a hard kill, or a graceful stop whose 5s drain an install_patches inside
// WUA cannot meet — produces no result at all, so the server row stays `sent`
// until the stale-command reaper's per-type budget (2h for patching) runs out,
// holding every power command for the device behind it. With the journal, the
// restarted agent reports the command failed on its first connect.
//
// Lifecycle: Begin when a command passes dedupe and starts executing; End only
// once its result has been handed to a delivery path (queued on the
// websocket, accepted over REST, or written to the outbox). Ending later
// rather than earlier is deliberate: a crash between the two then yields a
// synthetic failure for a command that may actually have finished, which the
// server resolves harmlessly (a terminal row ignores a second result), whereas
// ending first would lose both the result and the record that it ran.
//
// Only commands whose id is a UUID and whose type is not session-ephemeral
// are journaled — see journalable.
//
// Two locks, taken in this order. disk serialises the work on the files, which
// can wait for a slow disk without bound (RecoverOne also stores a result under
// it). mu guards the maps and is never held across disk work: HandedOff runs on
// the terminal lane and Acked on the websocket read pump (#14621).
type commandJournal struct {
	dir string
	// agentID is this enrolment. unownedForeign: entries that name none are an
	// earlier enrolment's too.
	agentID        string
	unownedForeign bool
	// store is nil without a command store. inUse: because another process has
	// it, whose files these are.
	store *storeGuard
	inUse atomic.Bool
	// unresolved lists the commands Recover left a record of.
	unresolved []string

	disk sync.Mutex
	// written holds the ids whose file this process wrote and has not removed.
	// Guarded by disk, not mu: End takes a command out of active before its file
	// goes, and in between the file must not pass for one of another process.
	written map[string]struct{}

	mu sync.Mutex
	// active holds the executions of this process, so End is a map lookup for
	// the overwhelming majority of results (terminal/tunnel/desktop frames,
	// monitor checks) that were never journaled — never a filesystem call.
	active map[string]execution
	// handOffExpected holds ids whose websocket delivery ran the command, so
	// that delivery's hand-off — and no other delivery's — clears the entry.
	handOffExpected map[string]struct{}
	// pinned holds ids whose result could not be persisted to the outbox.
	// End forgets them in memory but leaves the file, so the next start
	// reports the command failed rather than nothing at all.
	pinned map[string]struct{}
	// kept holds ids whose file End left behind for a pin. The result was
	// still sent directly, so an acknowledgement can yet arrive and clear it.
	kept map[string]struct{}

	// cleaner removes files for Acked, which must not wait for the disk.
	cleaner offload.Queue

	nowFn func() time.Time
}

// execution is one running command.
type execution struct {
	file     bool // there is a file for it
	finished bool // the command store has it as finished
}

func newCommandJournal(dir string) *commandJournal {
	return &commandJournal{
		dir:             dir,
		written:         make(map[string]struct{}),
		active:          make(map[string]execution),
		handOffExpected: make(map[string]struct{}),
		pinned:          make(map[string]struct{}),
		kept:            make(map[string]struct{}),
		nowFn:           time.Now,
	}
}

// commandJournalDir returns where the journal lives for a given outbox root.
func commandJournalDir(outboxRoot string) string {
	return filepath.Join(outboxRoot, commandJournalDirName)
}

// journalable reports whether a synthetic failure for cmd would mean anything
// to the server. Commands the server tracks — device_commands rows, discovery,
// backup and restore jobs — all use UUID ids; the server routes every non-UUID
// id (mon-*, snmp-*, tun-*, term-*, dev-push-*) to its rowless path
// (routes/agentWs.ts processCommandResult), where a failure is noise at best
// and, for an SNMP poll, a false failure recorded. Session-bound ephemeral
// commands are excluded even with a UUID id: their session dies with the
// process, and they are far too frequent to cost a disk write each.
//
// Only the 36-character form of a UUID counts, which is the only one the server
// sends and the command store takes. uuid.Parse also reads three others.
func journalable(cmd Command) bool {
	return !isEphemeralCommand(cmd.Type) && len(cmd.ID) == 36 && isUUID(cmd.ID)
}

func (j *commandJournal) entryPath(commandID string) string {
	return filepath.Join(j.dir, commandID+".json")
}

// Intake asks the command store what to do with one delivery of cmd, and has it
// recorded if it is to run; see storeGuard.intake. It waits for the disk, but not
// for ever.
func (j *commandJournal) Intake(cmd Command, giveUp <-chan struct{}, patience func() time.Duration, late func(cmdstore.IntakeDecision)) (cmdstore.IntakeDecision, error) {
	return j.guard().intake(cmd, giveUp, patience, late)
}

// Preview is what Intake would decide, without recording anything. It never
// waits.
func (j *commandJournal) Preview(cmd Command) cmdstore.IntakeDecision { return j.guard().preview(cmd) }

func (j *commandJournal) guard() *storeGuard {
	if j == nil {
		return nil
	}
	return j.store
}

// Begin records cmd as executing. Best effort: a journal that cannot be
// written only means a later crash falls back to the server's reaper, which
// is exactly the behaviour before the journal existed.
//
// It waits for the disk. A lifecycle command must not: it stops other work. With
// a command store it has no file, only the store's record.
func (j *commandJournal) Begin(cmd Command) {
	if j == nil || !journalable(cmd) {
		return
	}
	if j.store != nil && isLifecycleCommand(cmd.Type) {
		j.begin(cmd, false)
		return
	}
	j.disk.Lock()
	defer j.disk.Unlock()
	written := j.writeEntry(cmd)
	if written {
		j.written[cmd.ID] = struct{}{}
	}
	if !written && j.store == nil {
		return
	}
	j.begin(cmd, written)
}

func (j *commandJournal) begin(cmd Command, written bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.active[cmd.ID] = execution{file: written}
	// The record is this execution's now, whatever an earlier one left it for.
	delete(j.kept, cmd.ID)
}

// writeEntry must be called with j.disk held.
func (j *commandJournal) writeEntry(cmd Command) bool {
	if err := os.MkdirAll(j.dir, 0700); err != nil {
		log.Warn("failed to create command journal directory", "dir", j.dir, "error", err.Error())
		return false
	}
	payload, err := json.Marshal(commandJournalEntry{CommandID: cmd.ID, Type: cmd.Type, StartedAt: j.nowFn(), AgentID: j.agentID})
	if err != nil {
		log.Warn("failed to encode command journal entry", "commandId", cmd.ID, "error", err.Error())
		return false
	}
	path := j.entryPath(cmd.ID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, payload, 0600); err != nil {
		log.Warn("failed to write command journal entry", "commandId", cmd.ID, "error", err.Error())
		return false
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		log.Warn("failed to persist command journal entry", "commandId", cmd.ID, "error", err.Error())
		return false
	}
	return true
}

// Close closes the store's record of a command that is over. It waits for the
// disk, but not for ever.
func (j *commandJournal) Close(commandID string) { j.guard().finish(commandID) }

// Stored records that the result of commandID is on disk in the outbox, and
// must not be offered to the server before it returns: from here on a restart
// sends that result and does not report the command interrupted. It waits for
// the disk.
func (j *commandJournal) Stored(commandID string) {
	if j == nil || j.store == nil {
		return
	}
	j.store.finish(commandID)
	j.mu.Lock()
	defer j.mu.Unlock()
	if e, ok := j.active[commandID]; ok {
		e.finished = true
		j.active[commandID] = e
	}
}

// Running reports whether this process journaled commandID and its result has
// not been handed off yet.
func (j *commandJournal) Running(commandID string) bool {
	if j == nil {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	_, ok := j.active[commandID]
	return ok
}

// End clears the record for commandID once its result has been handed off.
// A no-op, with no filesystem access, for an id this process never journaled.
func (j *commandJournal) End(commandID string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	e := j.endLocked(commandID)
	j.mu.Unlock()
	j.clear(commandID, e)
}

// endLocked takes commandID out of the running commands. It returns the
// execution if its records are to be cleared, and else nil.
func (j *commandJournal) endLocked(commandID string) *execution {
	e, ok := j.active[commandID]
	if !ok {
		return nil
	}
	delete(j.active, commandID)
	delete(j.handOffExpected, commandID)
	if _, pinned := j.pinned[commandID]; pinned {
		// The result never reached the outbox: keep the record for Recover.
		delete(j.pinned, commandID)
		j.kept[commandID] = struct{}{}
		return nil
	}
	return &e
}

func (j *commandJournal) clear(commandID string, e *execution) {
	if e == nil {
		return
	}
	if !e.finished {
		// Handed off without a stored result: a backup's "started" reply, whose
		// outcome takes a way of its own.
		j.store.finish(commandID)
	}
	if e.file {
		j.removeEntry(commandID)
	}
}

// removeEntry deletes the file of an execution that is over, unless the same
// command has been started again since.
func (j *commandJournal) removeEntry(commandID string) {
	j.disk.Lock()
	defer j.disk.Unlock()
	j.mu.Lock()
	_, running := j.active[commandID]
	_, kept := j.kept[commandID]
	j.mu.Unlock()
	if running || kept {
		return
	}
	// A failed remove leaves a file Recover will turn into a synthetic
	// failure for a command that finished. That is harmless: by then the
	// server row is terminal, and a terminal row ignores a second result
	// (commandAcceptsAgentResultCondition), so the real result stands.
	if err := os.Remove(j.entryPath(commandID)); err != nil && !os.IsNotExist(err) {
		log.Warn("failed to clear command journal entry", "commandId", commandID, "error", err.Error())
		return
	}
	delete(j.written, commandID)
}

// ExpectHandOff marks cmd's current execution as the one whose websocket
// hand-off ends its entry. Called by HandleCommand only when its delivery
// actually ran the command, so a second delivery of the same id — answered
// "duplicate", or rejected before dedupe (pool full) — cannot clear the
// entry of an execution that is still running.
func (j *commandJournal) ExpectHandOff(cmd Command) {
	if j == nil || !journalable(cmd) {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if _, ok := j.active[cmd.ID]; ok {
		j.handOffExpected[cmd.ID] = struct{}{}
	}
}

// HandedOff ends commandID's entry if, and only if, ExpectHandOff marked the
// delivery whose result was just handed off.
//
// Reports whether that ended the command.
func (j *commandJournal) HandedOff(commandID string) bool {
	if j == nil {
		return false
	}
	var e *execution
	j.mu.Lock()
	_, expected := j.handOffExpected[commandID]
	if expected {
		e = j.endLocked(commandID)
	}
	j.mu.Unlock()
	j.clear(commandID, e)
	return expected
}

// Pin records that commandID's result could not be persisted, so the End
// that follows keeps its record for the next start's Recover. A no-op for an
// id that is not running.
func (j *commandJournal) Pin(commandID string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if _, ok := j.active[commandID]; ok {
		j.pinned[commandID] = struct{}{}
	}
}

// Unstored is Pin for a command that was refused, not run: there is no End to
// come. Without a store there is no record of it either.
func (j *commandJournal) Unstored(commandID string) {
	if j == nil || j.store == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.kept[commandID] = struct{}{}
}

// Acked notes that the server has a result of commandID that was sent without
// being stored. A pin is then no longer needed: the record goes soon, or with
// the End that is still to come. It says nothing about a command with no such
// result: what the server has may be the "started" reply of a backup. Does not
// wait for the disk.
func (j *commandJournal) Acked(commandID string) { j.answered(commandID, j.storeAcked) }

// Rejected is Acked for a result the server refuses to parse. The server has no
// result then, and may ask about the command for as long as its deadline, so
// the store goes on listing it.
func (j *commandJournal) Rejected(commandID string) { j.answered(commandID, j.storeFinish) }

func (j *commandJournal) answered(commandID string, record func(string)) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	_, pinned := j.pinned[commandID]
	_, kept := j.kept[commandID]
	delete(j.pinned, commandID)
	delete(j.kept, commandID)
	if kept {
		j.cleaner.Add(func() { j.removeEntry(commandID) })
	}
	if (pinned || kept) && j.store != nil {
		j.cleaner.Add(func() { record(commandID) })
	}
}

func (j *commandJournal) storeAcked(commandID string)  { j.store.acked(commandID) }
func (j *commandJournal) storeFinish(commandID string) { j.store.finish(commandID) }

// Settled notes that the server has the stored result of commandID. Does not
// wait for the disk.
func (j *commandJournal) Settled(commandID string) {
	if j != nil && j.store != nil {
		j.cleaner.Add(func() { j.storeAcked(commandID) })
	}
}

// Recover runs once at startup, before the first websocket connect and before
// this process takes any command. Every record left behind belongs to a command
// an earlier process took on and never handed a result off for. Each is reported
// failed through the outbox, so the first connect's replay delivers it — unless
// the outbox already holds that command's real result (the process died between
// the outbox write and the end of the record), which wins. Returns how many
// synthetic failures it queued.
//
// A record is cleared only once it is resolved, so one that cannot be read or
// outboxed now is retried at the next start rather than silently dropped.
func (j *commandJournal) Recover(outbox *resultOutbox) int {
	if j == nil || outbox == nil {
		return 0
	}
	j.disk.Lock()
	defer j.disk.Unlock()

	// A crash between Begin's write and its rename leaves a .tmp the glob
	// below never matches; clear them so they cannot accumulate.
	if tmps, err := filepath.Glob(filepath.Join(j.dir, "*.json.tmp")); err == nil {
		for _, tmp := range tmps {
			_ = os.Remove(tmp)
		}
	}

	if j.inUse.Load() {
		// Another agent process is alive and may be running these.
		j.unresolved = j.leftover()
		return 0
	}
	reported := 0
	for _, path := range j.files() {
		if j.recoverEntry(path, outbox, true) {
			reported++
		}
	}
	for _, ref := range j.unfinished() {
		if j.recoverRecorded(ref, outbox, true) {
			reported++
		}
	}
	if j.store != nil {
		// A result on disk whose command the store does not list: refused as the
		// agent stopped or could not record it, or left by an older release. The
		// agent must not come to say that it never accepted such a command.
		for _, id := range outbox.ids() {
			if _, listed := j.store.store.Lookup(id); !listed && isUUID(id) {
				j.store.finish(id)
			}
		}
	}
	j.unresolved = j.leftover()
	return reported
}

// RecoverFromPredecessor is the part of Recover that had to wait for the process
// that had the store, now that it may be gone. Reports whether it is.
func (j *commandJournal) RecoverFromPredecessor(outbox *resultOutbox) bool {
	if cmdstore.InUse(filepath.Dir(outbox.dir)) {
		return false
	}
	outbox.rescan() // results it stored since this process read the directory
	j.disk.Lock()
	defer j.disk.Unlock()
	j.inUse.Store(false)
	j.unresolved = nil
	for _, path := range j.files() {
		id := commandOf(path)
		if _, own := j.written[id]; own {
			continue
		}
		j.unresolved = append(j.unresolved, id)
		j.recoverEntry(path, outbox, true)
	}
	return true
}

func commandOf(path string) string { return strings.TrimSuffix(filepath.Base(path), ".json") }

// Unresolved lists the commands Recover left a record of: deferred ones, those
// that could not be reported, and those of another process. They must not run.
func (j *commandJournal) Unresolved() []string {
	if j == nil {
		return nil
	}
	return j.unresolved
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func (j *commandJournal) leftover() []string {
	var ids []string
	for _, path := range j.files() {
		ids = append(ids, commandOf(path))
	}
	return ids
}

func (j *commandJournal) files() []string {
	matches, err := filepath.Glob(filepath.Join(j.dir, "*.json"))
	if err != nil {
		log.Warn("failed to scan command journal", "dir", j.dir, "error", err.Error())
	}
	return matches
}

func (j *commandJournal) unfinished() []cmdstore.CommandRef {
	if j.store == nil {
		return nil
	}
	return j.store.store.Unfinished()
}

// OlderRecords lists what older releases left on disk, for a command store that
// is created now: the commands of this journal's files, and those whose result
// is in the outbox. The files stay until Recover has resolved them, so an import
// that is cut short is made up for by the next start.
func (j *commandJournal) OlderRecords(outbox *resultOutbox) []cmdstore.ImportEntry {
	var older []cmdstore.ImportEntry
	for _, path := range j.files() {
		if entry, err := readJournalEntry(path); err == nil && !j.foreign(entry) {
			older = append(older, cmdstore.ImportEntry{ID: entry.CommandID, Type: entry.Type, State: cmdstore.StateAccepted})
		}
	}
	for _, id := range outbox.ids() {
		if isUUID(id) {
			older = append(older, cmdstore.ImportEntry{ID: id, State: cmdstore.StateFinished})
		}
	}
	return older
}

// RecoverOne reports the record of commandID, left by Recover because its
// result was deferred, now that its owner says it is ready. A no-op when there
// is no such record. Returns whether it queued a result.
func (j *commandJournal) RecoverOne(commandID string, outbox *resultOutbox) bool {
	if j == nil || outbox == nil || !safeOutboxFilenameID(commandID) || j.inUse.Load() {
		return false
	}
	j.disk.Lock()
	defer j.disk.Unlock()
	if j.Running(commandID) {
		return false // its own result will come
	}
	if path := j.entryPath(commandID); fileExists(path) {
		return j.recoverEntry(path, outbox, false)
	}
	if j.store == nil {
		return false
	}
	entry, ok := j.store.store.Lookup(commandID)
	return ok && entry.State == cmdstore.StateAccepted &&
		j.recoverRecorded(cmdstore.CommandRef{ID: commandID, Type: entry.Type}, outbox, false)
}

var errCorruptJournalEntry = errors.New("corrupt command journal entry")

func readJournalEntry(path string) (commandJournalEntry, error) {
	var entry commandJournalEntry
	raw, err := os.ReadFile(path)
	if err != nil {
		return entry, err
	}
	if err := json.Unmarshal(raw, &entry); err != nil || !journalable(Command{ID: entry.CommandID, Type: entry.Type}) ||
		filepath.Base(path) != entry.CommandID+".json" {
		return entry, errCorruptJournalEntry
	}
	return entry, nil
}

// foreign reports whether entry was left by an earlier enrolment of the device.
// The server it is enrolled to now has not sent the command.
func (j *commandJournal) foreign(entry commandJournalEntry) bool {
	if entry.AgentID == "" {
		return j.unownedForeign
	}
	return j.agentID != "" && entry.AgentID != j.agentID
}

// recoverEntry reports one file left by an earlier process. With honorDefer,
// an entry whose type defers its result is left in place. Must be called with
// j.disk held.
func (j *commandJournal) recoverEntry(path string, outbox *resultOutbox, honorDefer bool) bool {
	entry, err := readJournalEntry(path)
	switch {
	case errors.Is(err, errCorruptJournalEntry):
		log.Warn("dropping corrupt command journal entry", "path", path)
		_ = os.Remove(path)
		return false
	case err != nil:
		log.Warn("skipping unreadable command journal entry", "path", path, "error", err.Error())
		return false
	case j.foreign(entry):
		log.Warn("dropping a command journal entry of an earlier enrolment of this device", "commandId", entry.CommandID)
		_ = os.Remove(path)
		return false
	}
	if j.store != nil {
		// Resolved before, by a start that could not remove the file.
		if known, ok := j.store.store.Lookup(entry.CommandID); ok && known.State == cmdstore.StateAcked {
			_ = os.Remove(path)
			return false
		}
	}
	done, reported := j.report(entry, outbox, honorDefer)
	if done {
		j.store.finish(entry.CommandID)
		_ = os.Remove(path)
	}
	return reported
}

// recoverRecorded is recoverEntry for a command the store lists as accepted.
func (j *commandJournal) recoverRecorded(ref cmdstore.CommandRef, outbox *resultOutbox, honorDefer bool) bool {
	done, reported := j.report(commandJournalEntry{CommandID: ref.ID, Type: ref.Type}, outbox, honorDefer)
	if done {
		j.store.finish(ref.ID)
	}
	return reported
}

// report queues a failed result for a command an earlier process left without
// one. done is false while the record of the command has to stay.
func (j *commandJournal) report(entry commandJournalEntry, outbox *resultOutbox, honorDefer bool) (done, reported bool) {
	if outbox.has(entry.CommandID) {
		return true, false
	}
	if honorDefer && resultDeferred(entry) {
		log.Info("command result deferred: its work continues outside the agent",
			"commandId", entry.CommandID, "commandType", entry.Type)
		return false, false
	}
	synthetic := websocket.CommandResult{
		Type:      "command_result",
		CommandID: entry.CommandID,
		Status:    "failed",
		// Synthetic: no exit was observed. ExitCode is not omitempty, so
		// zero would persist a false "exited 0".
		ExitCode: 1,
		Error:    interruptedCommandError,
	}
	switch entry.Type {
	case tools.CmdBackupRun:
		synthetic.Error = "Backup stopped because the agent was updated or restarted. The next run can resume from the last available checkpoint."
	case tools.CmdBackupRestore:
		synthetic.Error = "The agent restarted during this restore. Check the restored files before starting another restore."
	case tools.CmdBackupVerify, tools.CmdBackupTestRestore:
		synthetic.Error = "The agent restarted during verification. Run verification again."
	}
	// A command type that keeps its own durable record can say more than
	// "interrupted" (oem_update_run: lane, tool and stage).
	if body, ok := interruptedResultBody(entry); ok {
		synthetic.Stdout = body
	}
	if !outbox.enqueue(entry.Type, synthetic) {
		log.Warn("a command interrupted by the agent's restart cannot be reported yet; the next start tries again",
			"commandId", entry.CommandID, "commandType", entry.Type)
		return false, false
	}
	attrs := []any{"commandId", entry.CommandID, "commandType", entry.Type}
	if !entry.StartedAt.IsZero() {
		attrs = append(attrs, "startedAt", entry.StartedAt.Format(time.RFC3339))
	}
	log.Warn("reporting command interrupted by agent restart as failed", attrs...)
	return true, true
}

// Session is the agent session to name to the server, "" for none. It never
// waits.
func (j *commandJournal) Session() string { return j.guard().Session() }

// CloseStore lets go of the command store. It waits for the disk, but not for
// ever.
func (j *commandJournal) CloseStore() { j.guard().close() }

// openCommandJournal opens the journal under outbox, with the command store
// beside it if this machine can have one.
func openCommandJournal(outbox *resultOutbox) *commandJournal {
	j := newCommandJournal(commandJournalDir(outbox.dir))
	j.agentID = outbox.agentID
	guard, inUse := openCommandStore(outbox, storeOpenWait,
		func() []cmdstore.ImportEntry { return j.OlderRecords(outbox) },
		func() {
			j.unownedForeign = true
			outbox.setAsideUnowned()
		})
	j.store = guard
	j.inUse.Store(inUse)
	return j
}
