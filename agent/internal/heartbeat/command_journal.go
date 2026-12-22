package heartbeat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/uuid"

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
}

// commandJournal records which server-tracked commands this process is
// executing, one small file per command, so a restart can tell which of them
// died without a result.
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

	disk sync.Mutex

	mu sync.Mutex
	// active mirrors the files this process wrote, so End is a map lookup for
	// the overwhelming majority of results (terminal/tunnel/desktop frames,
	// monitor checks) that were never journaled — never a filesystem call.
	active map[string]struct{}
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

func newCommandJournal(dir string) *commandJournal {
	return &commandJournal{
		dir:             dir,
		active:          make(map[string]struct{}),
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
func journalable(cmd Command) bool {
	if isEphemeralCommand(cmd.Type) || !safeOutboxFilenameID(cmd.ID) {
		return false
	}
	_, err := uuid.Parse(cmd.ID)
	return err == nil
}

func (j *commandJournal) entryPath(commandID string) string {
	return filepath.Join(j.dir, commandID+".json")
}

// Begin records cmd as executing. Best effort: a journal that cannot be
// written only means a later crash falls back to the server's reaper, which
// is exactly the behaviour before the journal existed.
func (j *commandJournal) Begin(cmd Command) {
	if j == nil || !journalable(cmd) {
		return
	}
	j.disk.Lock()
	defer j.disk.Unlock()

	if err := os.MkdirAll(j.dir, 0700); err != nil {
		log.Warn("failed to create command journal directory", "dir", j.dir, "error", err.Error())
		return
	}
	payload, err := json.Marshal(commandJournalEntry{CommandID: cmd.ID, Type: cmd.Type, StartedAt: j.nowFn()})
	if err != nil {
		log.Warn("failed to encode command journal entry", "commandId", cmd.ID, "error", err.Error())
		return
	}
	path := j.entryPath(cmd.ID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, payload, 0600); err != nil {
		log.Warn("failed to write command journal entry", "commandId", cmd.ID, "error", err.Error())
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		log.Warn("failed to persist command journal entry", "commandId", cmd.ID, "error", err.Error())
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.active[cmd.ID] = struct{}{}
	// The file is this execution's now, whatever an earlier one left it for.
	delete(j.kept, cmd.ID)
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
	done := j.endLocked(commandID)
	j.mu.Unlock()
	if done {
		j.removeEntry(commandID)
	}
}

// endLocked reports whether the file of commandID is to be removed.
func (j *commandJournal) endLocked(commandID string) bool {
	if _, ok := j.active[commandID]; !ok {
		return false
	}
	delete(j.active, commandID)
	delete(j.handOffExpected, commandID)
	if _, pinned := j.pinned[commandID]; pinned {
		// The result never reached the outbox: keep the file for Recover.
		delete(j.pinned, commandID)
		j.kept[commandID] = struct{}{}
		return false
	}
	return true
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
	}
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
func (j *commandJournal) HandedOff(commandID string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	_, expected := j.handOffExpected[commandID]
	done := expected && j.endLocked(commandID)
	j.mu.Unlock()
	if done {
		j.removeEntry(commandID)
	}
}

// Pin records that commandID's result could not be persisted, so the End
// that follows keeps its file for the next start's Recover. A no-op for an
// id that is not journaled.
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

// Acked notes that the server has commandID's result. A pin is then no longer
// needed: the entry goes soon, or with the End that is still to come. Does not
// wait for the disk.
func (j *commandJournal) Acked(commandID string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	delete(j.pinned, commandID)
	if _, ok := j.kept[commandID]; ok {
		delete(j.kept, commandID)
		j.cleaner.Add(func() { j.removeEntry(commandID) })
	}
}

// Recover runs once at startup, before the first websocket connect. Every
// entry left behind belongs to a command the previous process started and
// never handed a result off for. Each is reported failed through the outbox,
// so the first connect's replay delivers it — unless the outbox already holds
// that command's real result (the process died between the outbox write and
// End), which wins. Returns how many synthetic failures it queued.
//
// An entry is removed only once it is resolved, so one that cannot be read or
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

	matches, err := filepath.Glob(filepath.Join(j.dir, "*.json"))
	if err != nil {
		log.Warn("failed to scan command journal", "dir", j.dir, "error", err.Error())
		return 0
	}
	if len(matches) == 0 {
		return 0
	}

	reported := 0
	for _, path := range matches {
		if j.recoverEntry(path, outbox, true) {
			reported++
		}
	}
	return reported
}

// RecoverOne reports the entry of commandID, left by Recover because its
// result was deferred, now that its owner says it is ready. A no-op when there
// is no such entry. Returns whether it queued a result.
func (j *commandJournal) RecoverOne(commandID string, outbox *resultOutbox) bool {
	if j == nil || outbox == nil || !safeOutboxFilenameID(commandID) {
		return false
	}
	j.disk.Lock()
	defer j.disk.Unlock()
	if j.Running(commandID) {
		return false // its own result will come
	}
	path := j.entryPath(commandID)
	if _, err := os.Stat(path); err != nil {
		return false
	}
	return j.recoverEntry(path, outbox, false)
}

// recoverEntry reports one entry left by a previous process. With honorDefer,
// an entry whose type defers its result is left in place. Must be called with
// j.disk held.
func (j *commandJournal) recoverEntry(path string, outbox *resultOutbox, honorDefer bool) bool {
	raw, err := os.ReadFile(path)
	if err != nil {
		log.Warn("skipping unreadable command journal entry", "path", path, "error", err.Error())
		return false
	}
	var entry commandJournalEntry
	if err := json.Unmarshal(raw, &entry); err != nil || !journalable(Command{ID: entry.CommandID, Type: entry.Type}) ||
		filepath.Base(path) != entry.CommandID+".json" {
		log.Warn("dropping corrupt command journal entry", "path", path)
		_ = os.Remove(path)
		return false
	}

	if outbox.has(entry.CommandID) {
		_ = os.Remove(path)
		return false
	}
	if honorDefer && resultDeferred(entry) {
		log.Info("command result deferred: its work continues outside the agent",
			"commandId", entry.CommandID, "commandType", entry.Type)
		return false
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
		return false
	}
	_ = os.Remove(path)
	log.Warn("reporting command interrupted by agent restart as failed",
		"commandId", entry.CommandID, "commandType", entry.Type,
		"startedAt", entry.StartedAt.Format(time.RFC3339))
	return true
}
