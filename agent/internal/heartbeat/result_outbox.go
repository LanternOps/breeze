package heartbeat

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/atomicrename"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/securefs"
	"github.com/breeze-rmm/agent/internal/websocket"
)

const resultOutboxDirName = "outbox"

// Bounds of a durable outbox. An entry lives for one round trip normally (the
// server's acknowledgement deletes it), so these only matter while the server
// is unreachable or cannot record results.
const (
	resultOutboxMaxPending = 256
	resultOutboxMaxBytes   = int64(64 << 20)
	resultOutboxMaxAge     = 7 * 24 * time.Hour
)

// Bounds of an outbox with no durable root, and the age limit of results for
// ids the server keeps no row for: what they were before results were kept
// until acknowledged.
const (
	legacyOutboxMaxPending = 20
	legacyOutboxMaxAge     = 48 * time.Hour
)

// Damaged entries are moved aside, not deleted, so they can be looked at. The
// suffix keeps them out of the "*.json" glob of this and of older releases.
const (
	damagedEntrySuffix = ".damaged"
	damagedEntryMax    = 16
)

// statusOnlyAtRestTypes names the command types whose stdout, stderr and
// result body are never written to disk: only the terminal status, exit code
// and error are. Empty by decision (#14621, decision 6); adding a type is a
// reviewed change to this map.
var statusOnlyAtRestTypes = map[string]bool{}

// errOutboxNotDurable is Put's answer when the outbox has no durable, private
// directory. The caller then delivers the result directly, and the outbox is
// only the retry buffer it was before (Enqueue).
var errOutboxNotDurable = errors.New("result outbox has no durable root")

// resultOutboxEntry is the on-disk envelope of one result. Its shape is shared
// with older releases, which must be able to read and deliver these files
// after a downgrade: add no field an older decoder needs, rename none.
type resultOutboxEntry struct {
	EnqueuedAt time.Time               `json:"enqueuedAt"`
	Result     websocket.CommandResult `json:"result"`
}

// outboxMeta is what the outbox remembers of an entry without holding its
// content in memory.
type outboxMeta struct {
	enqueuedAt time.Time
	size       int64
	// stripped: the entry has no stdout, stderr or result body to drop.
	stripped bool
	// gen tells two contents stored for one command id apart, so an
	// acknowledgement for the first cannot delete the second (AckGeneration).
	gen uint64
	// offered: this content has been handed to the websocket client since it
	// was stored or loaded. An acknowledgement on the socket names only the
	// command id; before this it can only be for an earlier frame.
	offered bool
}

// resultOutbox keeps command results on disk until the server acknowledges
// them (#14621). A result is stored (Put) before it is handed to the socket or
// to REST; Ack deletes it; Replay sends every remaining one again after a
// reconnect. An application-level acknowledgement is the only proof of
// receipt: a queued or even written frame can still be lost with the
// connection.
//
// Results for ids that are not UUIDs (mon-*, snmp-*, term-*, tun-*: rowless on
// the server and superseded by the next poll or session) are not kept this
// way. They reach the outbox only when their send failed (Enqueue), and leave
// it as soon as a replay queues them.
type resultOutbox struct {
	dir string
	// durable is false when there is no durable root, or the directory could
	// not be made private. The outbox then behaves as it did before #14621.
	durable    bool
	maxPending int
	maxBytes   int64
	maxAge     time.Duration

	mu       sync.Mutex
	prepared bool
	loaded   bool
	// unreadable: the last load skipped an entry it could not read.
	unreadable bool
	index      map[string]*outboxMeta
	total      int64
	nextGen    uint64
	// statusOnlyIDs remembers commands of a statusOnlyAtRestTypes type whose
	// Put failed, so a later Enqueue (which is not told the type) does not
	// write the body either.
	statusOnlyIDs map[string]struct{}

	droppedUnknown atomic.Uint64
	evicted        atomic.Uint64

	// Test seams. faultFn runs before each step of an entry write and can fail
	// it, or stop the process there.
	nowFn            func() time.Time
	faultFn          func(step string) error
	syncFile         func(*os.File) error
	syncDir          func(dir string) error
	statusOnlyAtRest map[string]bool
}

// newResultOutbox returns a durable outbox that persists results as JSON files
// under dir. dir is created on first use.
func newResultOutbox(dir string) *resultOutbox {
	return &resultOutbox{
		dir:              dir,
		durable:          true,
		maxPending:       resultOutboxMaxPending,
		maxBytes:         resultOutboxMaxBytes,
		maxAge:           resultOutboxMaxAge,
		index:            make(map[string]*outboxMeta),
		statusOnlyIDs:    make(map[string]struct{}),
		nowFn:            time.Now,
		syncFile:         (*os.File).Sync,
		syncDir:          syncOutboxDir,
		statusOnlyAtRest: statusOnlyAtRestTypes,
	}
}

// disableDurability turns the outbox into the retry buffer it was before
// results were kept until acknowledged. Call it before the outbox is shared.
func (o *resultOutbox) disableDurability() {
	o.durable = false
	o.maxPending = legacyOutboxMaxPending
	o.maxAge = legacyOutboxMaxAge
}

// openResultOutbox builds the agent's outbox and makes its directory private,
// including one an older release left with wider permissions.
func openResultOutbox() *resultOutbox {
	dir, durable := resultOutboxDir()
	o := newResultOutbox(dir)
	defer func() {
		// Now, not under the first connection's traffic.
		o.mu.Lock()
		defer o.mu.Unlock()
		o.ensureLoadedLocked()
	}()
	if !durable {
		log.Warn("no durable directory for command results; they are sent without being kept until acknowledged", "path", dir)
		o.disableDurability()
		return o
	}
	if err := ensurePrivateOutboxDir(dir); err != nil {
		log.Warn("the command result directory cannot be made private; results are sent without being kept until acknowledged",
			"path", dir, "error", err.Error())
		// The limits stay: results an earlier run kept here are still owed to
		// the server.
		o.durable = false
	}
	return o
}

func ensurePrivateOutboxDir(dir string) error {
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		return err
	}
	return securefs.CheckPrivateDir(dir)
}

// resultOutboxDir returns the directory results are kept under and whether it
// is durable. It uses the order of ipStatePath and reliabilityStatePath
// (per-user ~/.breeze, then the data directory), so results land beside the
// agent's other small state files. The temp directory is a last resort and not
// durable: the OS can clear it while the agent runs.
func resultOutboxDir() (dir string, durable bool) {
	if homeDir := perUserStateDir(); homeDir != "" {
		return filepath.Join(homeDir, resultOutboxDirName), true
	}
	if dataDir := strings.TrimSpace(config.GetDataDir()); dataDir != "" {
		return filepath.Join(dataDir, resultOutboxDirName), true
	}
	return filepath.Join(os.TempDir(), "breeze", resultOutboxDirName), false
}

func (o *resultOutbox) entryPath(commandID string) string {
	return filepath.Join(o.dir, commandID+".json")
}

// safeOutboxFilenameID reports whether a server-supplied CommandID can be used
// verbatim as an outbox filename component without escaping o.dir. The ID
// reaches us over IPC from the server's command, so a value containing a path
// separator or a "."/".." segment could otherwise redirect the write outside
// the outbox directory (path traversal, e.g. "../../etc/x"). We don't demand a
// strict UUID here — synthetic IDs like "cmd-1" are legitimate — only that the
// ID is a single, non-traversing path element on any platform.
func safeOutboxFilenameID(id string) bool {
	if strings.TrimSpace(id) == "" || id == "." || id == ".." {
		return false
	}
	// Reject both separators explicitly so a Windows-style "a\b" is caught even
	// on a POSIX host, where filepath.Base would not treat "\" as a separator.
	if strings.ContainsAny(id, `/\`) || strings.ContainsRune(id, os.PathSeparator) {
		return false
	}
	return filepath.Base(id) == id
}

func isUUID(id string) bool {
	_, err := uuid.Parse(id)
	return err == nil
}

// awaitsAck reports whether an entry stays on disk after a successful send,
// until the server acknowledges it.
func (o *resultOutbox) awaitsAck(commandID string) bool {
	return o.durable && isUUID(commandID)
}

func (o *resultOutbox) expiredLocked(commandID string, meta *outboxMeta) bool {
	maxAge := o.maxAge
	if !isUUID(commandID) && maxAge > legacyOutboxMaxAge {
		maxAge = legacyOutboxMaxAge
	}
	return o.nowFn().Sub(meta.enqueuedAt) > maxAge
}

func (o *resultOutbox) fault(step string) error {
	if o.faultFn == nil {
		return nil
	}
	return o.faultFn(step)
}

// decodeOutboxEntry keeps numbers in the result body as written: decoding them
// to float64 would change large integers on the way back to the server.
func decodeOutboxEntry(raw []byte) (resultOutboxEntry, error) {
	var entry resultOutboxEntry
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	err := dec.Decode(&entry)
	return entry, err
}

// loadLocked builds the index from the directory. An entry that cannot be
// decoded, or that names another command than its file does, is moved aside.
// One that cannot be read is left alone (it may be a transient problem) and
// picked up by a later load. Must be called with o.mu held.
func (o *resultOutbox) loadLocked() {
	previous := o.index
	o.index = make(map[string]*outboxMeta, len(previous))
	o.total = 0
	o.loaded = true
	o.unreadable = false

	// A crash between an entry's write and its rename leaves a .tmp that
	// nothing else would ever remove.
	if tmps, err := filepath.Glob(filepath.Join(o.dir, "*.json.tmp")); err == nil {
		for _, tmp := range tmps {
			_ = os.Remove(tmp)
		}
	}

	// Deliberately only the JSON files directly under the root: the command
	// journal and the PAM reconciliation outbox live in subdirectories with
	// rules of their own.
	matches, err := filepath.Glob(filepath.Join(o.dir, "*.json"))
	if err != nil {
		log.Warn("failed to scan the result outbox", "dir", o.dir, "error", err.Error())
		return
	}
	for _, path := range matches {
		raw, err := os.ReadFile(path)
		if err != nil {
			log.Warn("skipping unreadable result outbox entry", "path", path, "error", err.Error())
			o.unreadable = true
			continue
		}
		commandID := strings.TrimSuffix(filepath.Base(path), ".json")
		entry, err := decodeOutboxEntry(raw)
		if err == nil && entry.Result.CommandID != commandID {
			err = fmt.Errorf("entry holds the result of command %q", entry.Result.CommandID)
		}
		if err != nil {
			o.setAsideLocked(path, err)
			continue
		}
		meta := &outboxMeta{enqueuedAt: entry.EnqueuedAt, size: int64(len(raw)), stripped: !hasBodies(entry.Result)}
		if old, ok := previous[commandID]; ok {
			meta.gen, meta.offered = old.gen, old.offered
		} else {
			o.nextGen++
			meta.gen = o.nextGen
		}
		o.index[commandID] = meta
		o.total += meta.size
	}
	o.pruneDamagedLocked()
}

func (o *resultOutbox) ensureLoadedLocked() {
	if !o.loaded {
		o.loadLocked()
	}
}

func (o *resultOutbox) setAsideLocked(path string, cause error) {
	log.Error("moving a damaged result outbox entry aside", "path", path, "error", cause.Error())
	if err := atomicrename.Replace(path, path+damagedEntrySuffix); err != nil {
		log.Warn("could not move a damaged result outbox entry aside; removing it", "path", path, "error", err.Error())
		_ = os.Remove(path)
	}
}

// pruneDamagedLocked bounds the entries moved aside: they can hold command
// output, so they follow the outbox's own age limit.
func (o *resultOutbox) pruneDamagedLocked() {
	paths, err := filepath.Glob(filepath.Join(o.dir, "*"+damagedEntrySuffix))
	if err != nil || len(paths) == 0 {
		return
	}
	type damaged struct {
		path string
		mod  time.Time
	}
	kept := make([]damaged, 0, len(paths))
	for _, path := range paths {
		info, err := os.Lstat(path)
		if err != nil {
			continue
		}
		if o.nowFn().Sub(info.ModTime()) > o.maxAge {
			_ = os.Remove(path)
			continue
		}
		kept = append(kept, damaged{path, info.ModTime()})
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].mod.After(kept[j].mod) })
	for _, d := range kept[min(len(kept), damagedEntryMax):] {
		_ = os.Remove(d.path)
	}
}

// Put stores the result of a command before it is handed to the socket or to
// REST. When it returns nil the result survives a crash and a lost
// connection, and stays until Ack. It replaces an earlier result stored for
// the same id. cmdType may be empty when the caller does not know it.
//
// It returns errOutboxNotDurable when this agent keeps results in memory only.
func (o *resultOutbox) Put(cmdType string, result websocket.CommandResult) error {
	_, err := o.put(cmdType, result, true)
	return err
}

// put is Put that also returns the stored entry's generation. With replace
// false an entry already stored for the id is kept and generation 0 returned:
// a refusal of a second delivery must not overwrite what the first produced.
func (o *resultOutbox) put(cmdType string, result websocket.CommandResult, replace bool) (uint64, error) {
	if !o.durable {
		return 0, errOutboxNotDurable
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if !replace {
		o.ensureLoadedLocked()
		if o.existsLocked(result.CommandID) {
			return 0, nil
		}
	}
	earlier := o.index[result.CommandID]
	gen, err := o.storeLocked(cmdType, result)
	if err != nil && earlier != nil && o.index[result.CommandID] == earlier {
		// What is stored is not this command's result. Left there, it would
		// pass for it: in Enqueue, in a resend, and at the next start.
		o.removeLocked(result.CommandID)
	}
	return gen, err
}

// existsLocked reports whether a result for commandID is on disk, including an
// entry that could not be read when the directory was loaded.
func (o *resultOutbox) existsLocked(commandID string) bool {
	if _, ok := o.index[commandID]; ok {
		return true
	}
	if !safeOutboxFilenameID(commandID) {
		return false
	}
	_, err := os.Lstat(o.entryPath(commandID))
	return err == nil
}

// Enqueue persists a result whose delivery failed, so a later Replay retries
// it, even across a restart. A result Put already stored is left as it is.
// Reports whether the result is on disk.
func (o *resultOutbox) Enqueue(result websocket.CommandResult) bool {
	return o.enqueue("", result)
}

func (o *resultOutbox) enqueue(cmdType string, result websocket.CommandResult) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.awaitsAck(result.CommandID) {
		o.ensureLoadedLocked()
		if o.existsLocked(result.CommandID) {
			return true
		}
	}
	if _, err := o.storeLocked(cmdType, result); err != nil {
		log.Warn("failed to persist a command result to the outbox", "commandId", result.CommandID, "error", err.Error())
		return false
	}
	return true
}

func (o *resultOutbox) storeLocked(cmdType string, result websocket.CommandResult) (uint64, error) {
	id := result.CommandID
	if !safeOutboxFilenameID(id) {
		return 0, fmt.Errorf("refusing to store a result with an empty or unsafe command id %q", id)
	}
	if err := o.prepareDirLocked(); err != nil {
		return 0, err
	}
	o.ensureLoadedLocked()

	_, statusOnly := o.statusOnlyIDs[id]
	if statusOnly || (cmdType != "" && o.statusOnlyAtRest[cmdType]) {
		o.statusOnlyIDs[id] = struct{}{}
		result.Stdout, result.Stderr, result.Result = "", "", nil
	}
	result.Type = "command_result"

	gen, err := o.writeEntryLocked(o.nowFn(), result)
	if err != nil {
		return 0, err
	}
	delete(o.statusOnlyIDs, id)
	o.enforceBoundsLocked(id)
	return gen, nil
}

func (o *resultOutbox) prepareDirLocked() error {
	if o.prepared {
		if _, err := os.Stat(o.dir); err == nil {
			return nil
		}
	}
	var err error
	if o.durable {
		err = ensurePrivateOutboxDir(o.dir)
	} else {
		err = os.MkdirAll(o.dir, 0700)
	}
	if err != nil {
		return fmt.Errorf("prepare result outbox directory: %w", err)
	}
	o.prepared = true
	return nil
}

// writeEntryLocked writes one entry so that it is on stable storage when it
// returns: temporary file, fsync, rename, fsync of the directory.
func (o *resultOutbox) writeEntryLocked(enqueuedAt time.Time, result websocket.CommandResult) (uint64, error) {
	// The bytes stored are the bytes SendResult would send, so a body that
	// cannot be encoded, or is over the wire budget, costs the body here too
	// and never the terminal status.
	result, encoded, err := websocket.EncodeResultForWire(result)
	if err != nil {
		return 0, err
	}
	payload, err := json.Marshal(struct {
		EnqueuedAt time.Time       `json:"enqueuedAt"`
		Result     json.RawMessage `json:"result"`
	}{enqueuedAt, encoded})
	if err != nil {
		return 0, fmt.Errorf("encode result outbox entry: %w", err)
	}

	id := result.CommandID
	path := o.entryPath(id)
	tmp := path + ".tmp"
	// O_EXCL after a remove: a leftover (or planted) temporary is never
	// written through, and the new file gets its own mode.
	_ = os.Remove(tmp)
	if err := o.writeTempLocked(tmp, payload); err != nil {
		_ = os.Remove(tmp)
		return 0, fmt.Errorf("write result outbox entry: %w", err)
	}
	if err := o.fault("rename"); err != nil {
		_ = os.Remove(tmp)
		return 0, err
	}
	if err := atomicrename.Replace(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return 0, fmt.Errorf("publish result outbox entry: %w", err)
	}

	if old, ok := o.index[id]; ok {
		o.total -= old.size
	}
	o.nextGen++
	meta := &outboxMeta{enqueuedAt: enqueuedAt, size: int64(len(payload)), stripped: !hasBodies(result), gen: o.nextGen}
	o.index[id] = meta
	o.total += meta.size

	if err := o.fault("fsync-dir"); err != nil {
		return 0, err
	}
	if err := o.syncDir(o.dir); err != nil {
		return 0, fmt.Errorf("flush result outbox directory: %w", err)
	}
	return meta.gen, nil
}

func (o *resultOutbox) writeTempLocked(tmp string, payload []byte) error {
	if err := o.fault("write"); err != nil {
		return err
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err := f.Write(payload); err != nil {
		return errors.Join(err, f.Close())
	}
	if err := o.fault("fsync-file"); err != nil {
		return errors.Join(err, f.Close())
	}
	if err := o.syncFile(f); err != nil {
		return errors.Join(err, f.Close())
	}
	return f.Close()
}

// syncOutboxDir makes a rename in dir durable. Windows cannot flush a
// directory handle opened this way; NTFS journals the rename itself.
func syncOutboxDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(d.Sync(), d.Close())
}

// oldestFirstLocked returns the stored command ids, oldest first.
func (o *resultOutbox) oldestFirstLocked() []string {
	ids := make([]string, 0, len(o.index))
	for id := range o.index {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		a, b := o.index[ids[i]], o.index[ids[j]]
		if !a.enqueuedAt.Equal(b.enqueuedAt) {
			return a.enqueuedAt.Before(b.enqueuedAt)
		}
		return a.gen < b.gen
	})
	return ids
}

func (o *resultOutbox) removeLocked(commandID string) {
	meta, ok := o.index[commandID]
	if !ok {
		return
	}
	if err := os.Remove(o.entryPath(commandID)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		// Still on disk: the next start replays it once more, which the
		// server acknowledges without recording anything.
		log.Warn("failed to remove a result outbox entry", "commandId", commandID, "error", err.Error())
	}
	o.total -= meta.size
	delete(o.index, commandID)
}

// enforceBoundsLocked applies the age, count and size limits after justStored
// was written. Over the count, results for ids the server does not track go
// first, then the oldest (#8296: a burst of monitor results must not push out
// an install_patches result). Over the size, the oldest entries lose their
// bodies but keep their terminal status.
func (o *resultOutbox) enforceBoundsLocked(justStored string) {
	for id, meta := range o.index {
		if id != justStored && o.expiredLocked(id, meta) {
			log.Warn("dropping an expired command result", "commandId", id, "enqueuedAt", meta.enqueuedAt.Format(time.RFC3339))
			o.evicted.Add(1)
			o.removeLocked(id)
		}
	}

	if len(o.index) > o.maxPending {
		order := o.oldestFirstLocked()
		sort.SliceStable(order, func(i, j int) bool { return !isUUID(order[i]) && isUUID(order[j]) })
		for _, id := range order {
			if len(o.index) <= o.maxPending {
				break
			}
			if id == justStored {
				continue
			}
			o.evictLocked(id, "too many results pending")
		}
	}

	if o.maxBytes <= 0 || o.total <= o.maxBytes {
		return
	}
	order := o.oldestFirstLocked()
	for _, id := range order {
		if o.total <= o.maxBytes {
			return
		}
		if err := o.stripLocked(id); err != nil {
			log.Warn("could not drop the detail of a stored command result", "commandId", id, "error", err.Error())
		}
	}
	// Only when stripping could not write (a full disk) or did not free
	// enough: the bound still holds.
	for _, id := range order {
		if o.total <= o.maxBytes {
			return
		}
		if id != justStored {
			o.evictLocked(id, "stored results exceed the size limit")
		}
	}
}

func (o *resultOutbox) evictLocked(commandID, reason string) {
	total := o.evicted.Add(1)
	log.Warn("evicting an unacknowledged command result", "commandId", commandID, "reason", reason,
		"pending", len(o.index), "pendingBytes", o.total, "result_evicted_total", total)
	o.removeLocked(commandID)
}

func hasBodies(r websocket.CommandResult) bool {
	return r.Stdout != "" || r.Stderr != "" || r.Result != nil
}

const (
	strippedDetailNote = "output dropped by the agent: too many undelivered results were stored"
	// The server rejects a result whose error is longer than 10,000
	// characters, status included.
	maxStrippedErrorBytes = 9_000
)

// stripBodies drops the expendable part of a result and says so in its error.
func stripBodies(r websocket.CommandResult) websocket.CommandResult {
	r.Stdout, r.Stderr, r.Result = "", "", nil
	if r.Error == "" {
		r.Error = strippedDetailNote
		return r
	}
	if len(r.Error) > maxStrippedErrorBytes {
		r.Error = strings.ToValidUTF8(r.Error[:maxStrippedErrorBytes], "")
	}
	r.Error += " (" + strippedDetailNote + ")"
	return r
}

func (o *resultOutbox) stripLocked(commandID string) error {
	meta := o.index[commandID]
	if meta == nil || meta.stripped {
		return nil
	}
	raw, err := os.ReadFile(o.entryPath(commandID))
	if err != nil {
		return err
	}
	entry, err := decodeOutboxEntry(raw)
	if err != nil {
		return err
	}
	gen, offered := meta.gen, meta.offered
	if _, err := o.writeEntryLocked(entry.EnqueuedAt, stripBodies(entry.Result)); err != nil {
		return err
	}
	// Still the same result: an acknowledgement on its way settles it.
	o.index[commandID].gen, o.index[commandID].offered = gen, offered
	log.Warn("dropped the output of a stored command result to stay within the outbox size limit; its status is kept",
		"commandId", commandID)
	return nil
}

// has reports whether a result for commandID is stored. The command journal
// uses it at startup: a real result on disk must not be contradicted by a
// synthetic "interrupted" failure.
func (o *resultOutbox) has(commandID string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ensureLoadedLocked()
	return o.existsLocked(commandID)
}

// offer notes that the stored result of commandID is being handed to the
// websocket client, so that Ack may delete it from now on. It reports whether
// there is one that stays stored until then. For any other id it takes no
// lock: the client asks for every terminal, tunnel and monitor result.
func (o *resultOutbox) offer(commandID string) bool {
	if !o.awaitsAck(commandID) {
		return false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ensureLoadedLocked()
	meta, ok := o.index[commandID]
	if ok {
		meta.offered = true
	}
	return ok
}

// Get returns the stored result of commandID.
func (o *resultOutbox) Get(commandID string) (websocket.CommandResult, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ensureLoadedLocked()
	return o.getLocked(commandID)
}

func (o *resultOutbox) getLocked(commandID string) (websocket.CommandResult, bool) {
	if _, ok := o.index[commandID]; !ok {
		return websocket.CommandResult{}, false
	}
	path := o.entryPath(commandID)
	raw, err := os.ReadFile(path)
	if err != nil {
		log.Warn("stored command result cannot be read", "commandId", commandID, "error", err.Error())
		return websocket.CommandResult{}, false
	}
	entry, err := decodeOutboxEntry(raw)
	if err != nil || entry.Result.CommandID != commandID {
		if err == nil {
			err = errors.New("entry holds another command's result")
		}
		o.setAsideLocked(path, err)
		o.total -= o.index[commandID].size
		delete(o.index, commandID)
		return websocket.CommandResult{}, false
	}
	return entry.Result, true
}

// Ack deletes the entry of commandID: the server has answered on the socket
// that it recorded the result, or does not want it. An entry not yet offered
// to the socket stays: the answer is for an earlier frame with the same id.
//
// It runs on the websocket read pump for every acknowledged frame, so an id
// that is never kept costs no lock.
func (o *resultOutbox) Ack(commandID string) {
	if meta := o.lockOffered(commandID); meta != nil {
		o.removeLocked(commandID)
		o.mu.Unlock()
	}
}

// Reject is Ack for a result the server refuses to parse. Sending it again
// would be refused again, so it is moved aside for diagnosis.
func (o *resultOutbox) Reject(commandID string) {
	meta := o.lockOffered(commandID)
	if meta == nil {
		return
	}
	defer o.mu.Unlock()
	o.setAsideLocked(o.entryPath(commandID), errors.New("the server rejected the result as invalid"))
	o.total -= meta.size
	delete(o.index, commandID)
	o.pruneDamagedLocked()
}

// lockOffered returns the entry of commandID with o.mu held, or nil with o.mu
// not held if there is none that was offered to the socket.
func (o *resultOutbox) lockOffered(commandID string) *outboxMeta {
	if !o.awaitsAck(commandID) {
		return nil
	}
	o.mu.Lock()
	o.ensureLoadedLocked()
	delete(o.statusOnlyIDs, commandID)
	if meta, ok := o.index[commandID]; ok && meta.offered {
		return meta
	}
	o.mu.Unlock()
	return nil
}

// AckGeneration is Ack for one stored content: it leaves alone an entry
// written for the same id since put returned gen.
func (o *resultOutbox) AckGeneration(commandID string, gen uint64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if meta, ok := o.index[commandID]; ok && meta.gen == gen {
		o.removeLocked(commandID)
	}
}

// DropUnknown is AckGeneration for a result whose command no longer exists on
// the server.
func (o *resultOutbox) DropUnknown(commandID string, gen uint64) {
	total := o.droppedUnknown.Add(1)
	log.Warn("the server does not know this command; dropping its result",
		"commandId", commandID, "result_dropped_unknown_total", total)
	o.AckGeneration(commandID, gen)
}

// pacer spaces replayed results. wait blocks until a result of size bytes may
// be sent and reports false when the replay must stop.
type pacer interface {
	wait(size int64) bool
}

// errReplayStopped, returned by Replay's send, ends the replay: the connection
// is gone and the next one starts a new replay.
var errReplayStopped = errors.New("replay stopped")

// Replay sends every stored result again, oldest first, spaced by p (nil: not
// spaced). A sent entry stays until Ack, except where no acknowledgement is
// awaited (see awaitsAck). The lock is not held while waiting or sending, so
// new results are stored, and acknowledgements handled, during a replay.
func (o *resultOutbox) Replay(send func(websocket.CommandResult) error, p pacer) {
	o.mu.Lock()
	if o.unreadable {
		o.loaded = false // try the skipped entries again
	}
	o.ensureLoadedLocked()
	ids := o.oldestFirstLocked()
	o.mu.Unlock()
	if len(ids) == 0 {
		return
	}
	sent := 0
	defer func() {
		log.Info("replayed stored command results", "sent", sent, "stored", len(ids))
	}()

	for _, id := range ids {
		o.mu.Lock()
		meta, ok := o.index[id]
		if ok && o.expiredLocked(id, meta) {
			log.Warn("dropping an expired command result", "commandId", id)
			o.evicted.Add(1)
			o.removeLocked(id)
			ok = false
		}
		var size int64
		if ok {
			size = meta.size
		}
		o.mu.Unlock()
		if !ok {
			continue
		}
		if p != nil && !p.wait(size) {
			return
		}

		// Read after the wait: the entry may have been acknowledged or
		// replaced meanwhile.
		o.mu.Lock()
		result, ok := o.getLocked(id)
		var gen uint64
		if ok {
			gen = o.index[id].gen
		}
		o.mu.Unlock()
		if !ok {
			continue
		}
		if err := send(result); err != nil {
			if errors.Is(err, errReplayStopped) {
				return
			}
			log.Warn("failed to replay a stored command result", "commandId", id, "error", err.Error())
			continue
		}
		sent++
		if !o.awaitsAck(id) {
			o.AckGeneration(id, gen)
		}
	}
}

// Replays after a reconnect stay well inside the server's per-socket message
// budget (#14621).
const (
	replayInterval       = 100 * time.Millisecond // 10 results/s
	replayBytesPerSecond = 1 << 20
)

// replayPacer allows one result per replayInterval and replayBytesPerSecond on
// average, whichever is slower. The first result goes at once.
type replayPacer struct {
	// done ends the replay when closed. nil never does.
	done <-chan struct{}
	stop <-chan struct{}
	next time.Time

	nowFn func() time.Time
	sleep func(time.Duration) bool
}

func newReplayPacer(done, stop <-chan struct{}) *replayPacer {
	p := &replayPacer{done: done, stop: stop, nowFn: time.Now}
	p.sleep = p.sleepUnlessStopped
	return p
}

func (p *replayPacer) sleepUnlessStopped(d time.Duration) bool {
	select {
	case <-p.done:
		return false
	case <-p.stop:
		return false
	default:
	}
	timer := time.NewTimer(max(d, 0))
	defer timer.Stop()
	select {
	case <-p.done:
		return false
	case <-p.stop:
		return false
	case <-timer.C:
		return true
	}
}

func (p *replayPacer) wait(size int64) bool {
	if !p.sleep(p.next.Sub(p.nowFn())) {
		return false
	}
	cost := time.Duration(float64(size) / replayBytesPerSecond * float64(time.Second))
	p.next = p.nowFn().Add(max(cost, replayInterval))
	return true
}
