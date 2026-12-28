package heartbeat

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/atomicrename"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/offload"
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
	EnqueuedAt time.Time `json:"enqueuedAt"`
	// AgentID is the enrolment the result belongs to. Empty in an entry of an
	// older release, which does not read it either.
	AgentID string                  `json:"agentId,omitempty"`
	Result  websocket.CommandResult `json:"result"`
}

// contentDigest identifies the wire form of a result.
type contentDigest = [sha256.Size]byte

// outboxMeta is what the outbox remembers of an entry without holding its
// content in memory.
type outboxMeta struct {
	enqueuedAt time.Time
	size       int64
	// stripped: the entry has no stdout, stderr or result body to drop.
	stripped bool
	// gen tells two contents stored for one command id apart, so an
	// acknowledgement for the first cannot delete the second.
	gen uint64
	// unowned: the entry names no agent (resultOutboxEntry.AgentID).
	unowned bool
	// original is the wire form of the result as it was handed in, before any
	// body was dropped from the stored copy; read that of the entry as Get last
	// returned it (a body decoded from disk can encode differently). A frame
	// with either content carries this entry (Stored). Zero when not known.
	original, read contentDigest
	// final: an undelivered result does not replace this one. It was stored
	// before its hand-off, or by an earlier process, which left no word on it.
	final bool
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
//
// Two locks, taken in this order. disk serialises all work on the directory
// and is held while that waits for the disk, which has no upper bound. mu
// guards the index and is never held across disk work. Whatever keeps the
// websocket alive (its pumps, its reconnect, its stop) takes mu at most: Stored,
// Ack and Reject.
//
// An entry joins the index when it is safely on disk, and leaves it at once
// when its answer arrives; the file goes later, under disk (settled). So while
// disk is held, a file whose id is in neither is one that could not be read.
type resultOutbox struct {
	dir string
	// agentID is this enrolment. Entries of another one are not sent.
	agentID string
	// durable is false when there is no durable root, or the directory could
	// not be made private. The outbox then behaves as it did before #14621.
	durable    bool
	maxPending int
	maxBytes   int64
	maxAge     time.Duration

	// disk also guards the fields up to mu. Take it with lockDisk.
	disk     sync.Mutex
	prepared bool
	loaded   bool
	// unreadable: the last scan skipped an entry it could not read.
	unreadable bool

	mu      sync.Mutex
	index   map[string]*outboxMeta
	total   int64
	nextGen uint64
	// settled holds the ids whose entry was answered for and whose file is
	// still there, and what to do with it.
	settled map[string]settlement
	// statusOnlyIDs remembers commands of a statusOnlyAtRestTypes type whose
	// Put failed, so a later Enqueue (which is not told the type) does not
	// write the body either.
	statusOnlyIDs map[string]struct{}

	// cleaner removes the files of settled entries for callers that must not
	// wait for the disk.
	cleaner offload.Queue

	droppedUnknown atomic.Uint64
	evicted        atomic.Uint64

	// Test seams. faultFn runs before each step of an entry write and can fail
	// it, or stop the process there; evictFn sees each entry a limit removed.
	nowFn            func() time.Time
	faultFn          func(step string) error
	evictFn          func(commandID string, gen uint64)
	syncFile         func(*os.File) error
	syncDir          func(dir string) error
	statusOnlyAtRest map[string]bool
}

// settlement is what is left to do with the file of an answered entry.
type settlement int

const (
	settledAccepted settlement = iota // delete it
	settledRejected                   // move it aside for diagnosis
	settledStuck                      // delete it; that failed before, and was logged
)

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
		settled:          make(map[string]settlement),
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
func openResultOutbox(agentID string) *resultOutbox {
	dir, durable := resultOutboxDir()
	o := newResultOutbox(dir)
	o.agentID = agentID
	defer func() {
		// Now: Stored and Ack know only what is loaded.
		o.lockDisk()
		o.disk.Unlock()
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

// expired must be called with o.disk held (nowFn).
func (o *resultOutbox) expired(commandID string, meta outboxMeta) bool {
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

// lockDisk takes o.disk, loads the directory on first use, and finishes what
// earlier answers left to do there.
func (o *resultOutbox) lockDisk() {
	o.disk.Lock()
	if !o.loaded {
		o.scan()
	}
	o.finishSettled()
}

// finishSettled removes the files of answered entries. Such an id is not in the
// index, and only a holder of o.disk can store something for it again, so the
// file is the answered one. Must be called with o.disk held.
func (o *resultOutbox) finishSettled() {
	o.mu.Lock()
	settled := o.settled
	o.settled = make(map[string]settlement)
	o.mu.Unlock()
	rejected := false
	for id, how := range settled {
		if how == settledRejected {
			rejected = true
			o.setAside(id, errors.New("the server rejected the result as invalid"))
			continue
		}
		o.removeFile(id, how == settledStuck)
	}
	if rejected {
		o.pruneDamaged()
	}
}

// scan adds the entries of the directory to the index that are not in it yet.
// An entry that cannot be decoded, or that names another command than its file
// does, is moved aside. One that cannot be read is left alone (it may be a
// transient problem) and picked up by a later scan. Must be called with o.disk
// held.
func (o *resultOutbox) scan() {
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
		commandID := strings.TrimSuffix(filepath.Base(path), ".json")
		if o.known(commandID) {
			continue
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			log.Warn("skipping unreadable result outbox entry", "path", path, "error", err.Error())
			o.unreadable = true
			continue
		}
		entry, err := decodeOutboxEntry(raw)
		if err == nil && entry.Result.CommandID != commandID {
			err = fmt.Errorf("entry holds the result of command %q", entry.Result.CommandID)
		}
		if err == nil && entry.AgentID != "" && o.agentID != "" && entry.AgentID != o.agentID {
			err = errOtherEnrolment
		}
		if err != nil {
			o.setAside(commandID, err)
			continue
		}
		o.publish(commandID, outboxMeta{
			enqueuedAt: entry.EnqueuedAt, size: int64(len(raw)), stripped: !hasBodies(entry.Result), final: true,
			unowned: entry.AgentID == "",
		})
	}
	o.pruneDamaged()
}

// errOtherEnrolment: the device was enrolled again since. The server it is
// enrolled to now does not know the command, and may be somebody else's.
var errOtherEnrolment = errors.New("it belongs to an earlier enrolment of this device")

// setAsideUnowned treats the entries that name no agent as those of an earlier
// enrolment. Call it when the command store turns out to be another agent's.
func (o *resultOutbox) setAsideUnowned() {
	o.lockDisk()
	defer o.disk.Unlock()
	for _, e := range o.oldestFirst() {
		if e.unowned && o.unindex(e.id, e.gen) {
			o.setAside(e.id, errOtherEnrolment)
		}
	}
	o.pruneDamaged()
}

// known reports whether commandID has an entry, or one whose file is about to
// go. With o.disk held, only the first of these can become the second.
func (o *resultOutbox) known(commandID string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	_, stored := o.index[commandID]
	_, settled := o.settled[commandID]
	return stored || settled
}

// publish enters an entry that is on disk into the index, in place of any
// earlier one for the id, and returns its generation. Must be called with
// o.disk held.
func (o *resultOutbox) publish(commandID string, meta outboxMeta) uint64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	if old, ok := o.index[commandID]; ok {
		o.total -= old.size
	}
	// An answer to the earlier entry left a file to remove: this one replaced it.
	delete(o.settled, commandID)
	o.nextGen++
	meta.gen = o.nextGen
	o.index[commandID] = &meta
	o.total += meta.size
	return meta.gen
}

// lookup returns a copy of what the index says about commandID.
func (o *resultOutbox) lookup(commandID string) (outboxMeta, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	meta, ok := o.index[commandID]
	if !ok {
		return outboxMeta{}, false
	}
	return *meta, true
}

// unindex takes the entry of generation gen out of the index and reports
// whether it was still there.
func (o *resultOutbox) unindex(commandID string, gen uint64) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.unindexLocked(commandID, gen)
}

func (o *resultOutbox) unindexLocked(commandID string, gen uint64) bool {
	meta, ok := o.index[commandID]
	if !ok || meta.gen != gen {
		return false
	}
	o.total -= meta.size
	delete(o.index, commandID)
	return true
}

// setAside moves the file of an entry that is not in the index out of the way.
// Must be called with o.disk held.
func (o *resultOutbox) setAside(commandID string, cause error) {
	path := o.entryPath(commandID)
	log.Error("moving a damaged result outbox entry aside", "path", path, "error", cause.Error())
	if err := atomicrename.Replace(path, path+damagedEntrySuffix); err != nil {
		log.Warn("could not move a damaged result outbox entry aside; removing it", "path", path, "error", err.Error())
		o.removeFile(commandID, false)
	}
}

// pruneDamaged bounds the entries moved aside: they can hold command output, so
// they follow the outbox's own age limit.
func (o *resultOutbox) pruneDamaged() {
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
	o.lockDisk()
	defer o.disk.Unlock()
	if !replace && o.exists(result.CommandID) {
		return 0, nil
	}
	earlier, hadEarlier := o.lookup(result.CommandID)
	gen, err := o.store(cmdType, result, true)
	if err != nil && hadEarlier && o.unindex(result.CommandID, earlier.gen) {
		// What is stored is not this command's result. Left there, it would
		// pass for it: in Enqueue, in a resend, and at the next start.
		o.removeFile(result.CommandID, false)
	}
	return gen, err
}

// exists reports whether a result for commandID is on disk, including an entry
// that could not be read when the directory was scanned. Must be called with
// o.disk held.
func (o *resultOutbox) exists(commandID string) bool {
	if _, ok := o.lookup(commandID); ok {
		return true
	}
	// Answered since lockDisk: its file is as good as gone.
	if o.known(commandID) || !safeOutboxFilenameID(commandID) {
		return false
	}
	_, err := os.Lstat(o.entryPath(commandID))
	return err == nil
}

// Enqueue persists a result whose delivery failed, so a later Replay retries
// it, even across a restart. A result Put already stored is left as it is; one
// that an earlier failed delivery stored gives way to this one. Reports whether
// a result is on disk.
func (o *resultOutbox) Enqueue(result websocket.CommandResult) bool {
	return o.enqueue("", result)
}

func (o *resultOutbox) enqueue(cmdType string, result websocket.CommandResult) bool {
	if o.keepsStored(result) {
		return true // the usual case, and it does not wait for the disk
	}
	o.lockDisk()
	defer o.disk.Unlock()
	if o.awaitsAck(result.CommandID) {
		_, stored := o.lookup(result.CommandID)
		if o.keepsStored(result) || (!stored && o.exists(result.CommandID)) {
			return true
		}
	}
	if _, err := o.store(cmdType, result, false); err != nil {
		log.Warn("failed to persist a command result to the outbox", "commandId", result.CommandID, "error", err.Error())
		return false
	}
	return true
}

// keepsStored reports whether the entry of an undelivered result's id stays as
// it is: it is final, or the same result.
func (o *resultOutbox) keepsStored(result websocket.CommandResult) bool {
	if !o.awaitsAck(result.CommandID) {
		return false
	}
	meta, ok := o.lookup(result.CommandID)
	if !ok || meta.final {
		return ok
	}
	result.Type = "command_result"
	_, data, err := websocket.EncodeResultForWire(result)
	return err == nil && meta.holds(sha256.Sum256(data))
}

func (m *outboxMeta) holds(content contentDigest) bool {
	return content == m.original || content == m.read
}

// store writes result and applies the limits. The entry is in the index even
// when it returns an error, if only the flush of the directory failed: the file
// is in place then. Must be called with o.disk held.
func (o *resultOutbox) store(cmdType string, result websocket.CommandResult, final bool) (uint64, error) {
	id := result.CommandID
	if !safeOutboxFilenameID(id) {
		return 0, fmt.Errorf("refusing to store a result with an empty or unsafe command id %q", id)
	}
	if err := o.prepareDir(); err != nil {
		return 0, err
	}

	// The bytes stored are the bytes SendResult would send, so a body that
	// cannot be encoded, or is over the wire budget, costs the body here too
	// and never the terminal status.
	result.Type = "command_result"
	result, encoded, err := websocket.EncodeResultForWire(result)
	if err != nil {
		return 0, err
	}
	meta := outboxMeta{enqueuedAt: o.nowFn(), original: sha256.Sum256(encoded), final: final}
	if o.statusOnly(id, cmdType) {
		result.Stdout, result.Stderr, result.Result = "", "", nil
		if result, encoded, err = websocket.EncodeResultForWire(result); err != nil {
			return 0, err
		}
	}
	meta.stripped = !hasBodies(result)

	size, err := o.writeEntry(id, resultOutboxEntry{EnqueuedAt: meta.enqueuedAt, AgentID: o.agentID}, encoded)
	if size == 0 {
		return 0, err
	}
	meta.size = size
	gen := o.publish(id, meta)
	if err == nil {
		o.mu.Lock()
		delete(o.statusOnlyIDs, id)
		o.mu.Unlock()
	}
	o.enforceBounds(id)
	if err != nil {
		return 0, err
	}
	return gen, nil
}

// statusOnly reports whether the output of this result may not be stored, and
// remembers it until the result is.
func (o *resultOutbox) statusOnly(commandID, cmdType string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, ok := o.statusOnlyIDs[commandID]; !ok && (cmdType == "" || !o.statusOnlyAtRest[cmdType]) {
		return false
	}
	o.statusOnlyIDs[commandID] = struct{}{}
	return true
}

func (o *resultOutbox) prepareDir() error {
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

// writeEntry writes one entry so that it is on stable storage when it returns:
// temporary file, fsync, rename, fsync of the directory. encoded is the result
// of envelope as it is to be stored. It returns the size of the entry, or 0 if
// it was not renamed into place. Must be called with o.disk held, and not with
// o.mu.
func (o *resultOutbox) writeEntry(commandID string, envelope resultOutboxEntry, encoded []byte) (int64, error) {
	payload, err := json.Marshal(struct {
		EnqueuedAt time.Time       `json:"enqueuedAt"`
		AgentID    string          `json:"agentId,omitempty"`
		Result     json.RawMessage `json:"result"`
	}{envelope.EnqueuedAt, envelope.AgentID, encoded})
	if err != nil {
		return 0, fmt.Errorf("encode result outbox entry: %w", err)
	}

	path := o.entryPath(commandID)
	tmp := path + ".tmp"
	// O_EXCL after a remove: a leftover (or planted) temporary is never
	// written through, and the new file gets its own mode.
	_ = os.Remove(tmp)
	if err := o.writeTemp(tmp, payload); err != nil {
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

	size := int64(len(payload))
	if err := o.fault("fsync-dir"); err != nil {
		return size, err
	}
	if err := o.syncDir(o.dir); err != nil {
		return size, fmt.Errorf("flush result outbox directory: %w", err)
	}
	return size, nil
}

func (o *resultOutbox) writeTemp(tmp string, payload []byte) error {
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

// storedEntry is one line of a snapshot of the index.
type storedEntry struct {
	id string
	outboxMeta
}

// oldestFirst returns the entries as they are now, oldest first.
func (o *resultOutbox) oldestFirst() []storedEntry {
	o.mu.Lock()
	entries := make([]storedEntry, 0, len(o.index))
	for id, meta := range o.index {
		entries = append(entries, storedEntry{id, *meta})
	}
	o.mu.Unlock()
	sort.Slice(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if !a.enqueuedAt.Equal(b.enqueuedAt) {
			return a.enqueuedAt.Before(b.enqueuedAt)
		}
		return a.gen < b.gen
	})
	return entries
}

// rescan takes in entries another process has stored since the directory was
// read.
func (o *resultOutbox) rescan() {
	o.lockDisk()
	defer o.disk.Unlock()
	o.scan()
}

// ids lists the commands with a stored result, oldest first.
func (o *resultOutbox) ids() []string {
	o.lockDisk() // loads it
	entries := o.oldestFirst()
	o.disk.Unlock()
	ids := make([]string, len(entries))
	for i, e := range entries {
		ids[i] = e.id
	}
	return ids
}

// load returns the number of entries and their size.
func (o *resultOutbox) load() (pending int, bytes int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.index), o.total
}

// removeFile deletes the file of an entry that is not in the index. If that
// fails (a scanner holds the file open), the id stays settled: the next user of
// the disk tries again, and until then the file does not pass for an entry that
// could not be read. If the process ends first, the next one sends the result
// once more, which the server acknowledges without recording anything. Must be
// called with o.disk held.
func (o *resultOutbox) removeFile(commandID string, again bool) {
	err := os.Remove(o.entryPath(commandID))
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return
	}
	if !again {
		log.Warn("failed to remove a result outbox entry; trying again later", "commandId", commandID, "error", err.Error())
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.settled[commandID] = settledStuck
}

// enforceBounds applies the age, count and size limits after justStored was
// written. Over the count, results for ids the server does not track go first,
// then the oldest (#8296: a burst of monitor results must not push out an
// install_patches result). Over the size, the oldest entries lose their bodies
// but keep their terminal status. Must be called with o.disk held.
func (o *resultOutbox) enforceBounds(justStored string) {
	order := o.oldestFirst()
	for _, e := range order {
		if e.id != justStored && o.expired(e.id, e.outboxMeta) {
			o.dropExpired(e)
		}
	}

	if pending, _ := o.load(); pending > o.maxPending {
		byRank := slices.Clone(order)
		sort.SliceStable(byRank, func(i, j int) bool { return !isUUID(byRank[i].id) && isUUID(byRank[j].id) })
		for _, e := range byRank {
			if pending, _ := o.load(); pending <= o.maxPending {
				break
			}
			if e.id != justStored {
				o.evict(e, "too many results pending")
			}
		}
	}

	overSize := func() bool {
		_, bytes := o.load()
		return o.maxBytes > 0 && bytes > o.maxBytes
	}
	for _, e := range order {
		if !overSize() {
			return
		}
		if err := o.strip(e); err != nil {
			log.Warn("could not drop the detail of a stored command result", "commandId", e.id, "error", err.Error())
		}
	}
	// Only when stripping could not write (a full disk) or did not free
	// enough: the bound still holds.
	for _, e := range order {
		if !overSize() {
			return
		}
		if e.id != justStored {
			o.evict(e, "stored results exceed the size limit")
		}
	}
}

// drop removes an entry over a limit, unless it was answered or replaced since
// the snapshot e is from. Must be called with o.disk held.
func (o *resultOutbox) drop(e storedEntry) bool {
	if !o.unindex(e.id, e.gen) {
		return false
	}
	o.evicted.Add(1)
	if o.evictFn != nil {
		o.evictFn(e.id, e.gen)
	}
	o.removeFile(e.id, false)
	return true
}

func (o *resultOutbox) dropExpired(e storedEntry) {
	if o.drop(e) {
		log.Warn("dropping an expired command result", "commandId", e.id, "enqueuedAt", e.enqueuedAt.Format(time.RFC3339))
	}
}

func (o *resultOutbox) evict(e storedEntry, reason string) {
	if o.drop(e) {
		pending, bytes := o.load()
		log.Warn("evicted an unacknowledged command result", "commandId", e.id, "reason", reason,
			"pending", pending, "pendingBytes", bytes, "result_evicted_total", o.evicted.Load())
	}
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

// strip drops the bodies of a stored result. It stays the same result: its age
// and generation do not change. Must be called with o.disk held.
func (o *resultOutbox) strip(e storedEntry) error {
	if meta, ok := o.lookup(e.id); !ok || meta.gen != e.gen || meta.stripped {
		return nil
	}
	raw, err := os.ReadFile(o.entryPath(e.id))
	if err != nil {
		return err
	}
	entry, err := decodeOutboxEntry(raw)
	if err != nil {
		return err
	}
	_, encoded, err := websocket.EncodeResultForWire(stripBodies(entry.Result))
	if err != nil {
		return err
	}
	size, err := o.writeEntry(e.id, entry, encoded)
	if size == 0 {
		return err
	}
	// A failed flush of the directory does not matter here: a power loss can
	// only bring back the same result with its output.
	o.mu.Lock()
	// Gone if it was answered during the write: then its file is removed as
	// any other's (settled).
	if meta, ok := o.index[e.id]; ok && meta.gen == e.gen {
		o.total += size - meta.size
		meta.size, meta.stripped, meta.read = size, true, contentDigest{}
	}
	o.mu.Unlock()
	log.Warn("dropped the output of a stored command result to stay within the outbox size limit; its status is kept",
		"commandId", e.id)
	return nil
}

// has reports whether a result for commandID is stored. The command journal
// uses it at startup: a real result on disk must not be contradicted by a
// synthetic "interrupted" failure.
func (o *resultOutbox) has(commandID string) bool {
	o.lockDisk()
	defer o.disk.Unlock()
	return o.exists(commandID)
}

// Stored returns the generation of the entry that holds exactly this result,
// whose wire form is data, if it is one that stays until it is acknowledged,
// and 0 otherwise: nothing is stored for the id, or something else, or this is
// an interim reply. The websocket client asks for every frame, terminal output
// included, so an id that is never kept costs no lock, and none waits for the
// disk.
func (o *resultOutbox) Stored(result websocket.CommandResult, data []byte) uint64 {
	if result.Interim || !o.awaitsAck(result.CommandID) {
		return 0
	}
	if meta, ok := o.lookup(result.CommandID); ok && meta.holds(sha256.Sum256(data)) {
		return meta.gen
	}
	return 0
}

// Get returns the stored result of commandID.
func (o *resultOutbox) Get(commandID string) (websocket.CommandResult, bool) {
	result, _, ok := o.fetch(commandID)
	return result, ok
}

// fetch is Get that also returns the generation of the entry, for Ack.
func (o *resultOutbox) fetch(commandID string) (websocket.CommandResult, uint64, bool) {
	o.lockDisk()
	defer o.disk.Unlock()
	return o.readEntry(commandID)
}

// readEntry returns the stored result of commandID and its generation. Must be
// called with o.disk held.
func (o *resultOutbox) readEntry(commandID string) (websocket.CommandResult, uint64, bool) {
	none := websocket.CommandResult{}
	meta, ok := o.lookup(commandID)
	if !ok {
		return none, 0, false
	}
	path := o.entryPath(commandID)
	raw, err := os.ReadFile(path)
	if err != nil {
		log.Warn("stored command result cannot be read", "commandId", commandID, "error", err.Error())
		if errors.Is(err, fs.ErrNotExist) {
			o.unindex(commandID, meta.gen) // somebody else removed it
		}
		return none, 0, false
	}
	entry, err := decodeOutboxEntry(raw)
	if err != nil || entry.Result.CommandID != commandID {
		if err == nil {
			err = errors.New("entry holds another command's result")
		}
		if o.unindex(commandID, meta.gen) {
			o.setAside(commandID, err)
		}
		return none, 0, false
	}
	_, data, err := websocket.EncodeResultForWire(entry.Result)
	if err != nil {
		log.Warn("stored command result cannot be sent again", "commandId", commandID, "error", err.Error())
		return none, 0, false
	}
	digest := sha256.Sum256(data)
	o.mu.Lock()
	defer o.mu.Unlock()
	current, ok := o.index[commandID]
	if !ok {
		return none, 0, false // answered while it was read
	}
	current.read = digest
	return entry.Result, current.gen, true
}

// Ack deletes the entry of commandID if it is still the one of generation gen:
// the server has answered that it recorded that result, or does not want it.
// Neither this nor Reject waits for the disk; the file goes soon after. If the
// process ends before that, the next one sends the result once more. Reports
// whether there was such an entry.
func (o *resultOutbox) Ack(commandID string, gen uint64) bool {
	return o.settle(commandID, gen, settledAccepted)
}

// Reject is Ack for a result the server refuses to parse. Sending it again
// would be refused again, so it is moved aside for diagnosis.
func (o *resultOutbox) Reject(commandID string, gen uint64) {
	o.settle(commandID, gen, settledRejected)
}

func (o *resultOutbox) settle(commandID string, gen uint64, how settlement) bool {
	o.mu.Lock()
	delete(o.statusOnlyIDs, commandID)
	answered := o.unindexLocked(commandID, gen)
	if answered {
		o.settled[commandID] = how
	}
	o.mu.Unlock()
	if answered {
		o.cleaner.Add(func() {
			o.lockDisk()
			o.disk.Unlock()
		})
	}
	return answered
}

// DropUnknown is Ack for a result whose command no longer exists on the server.
func (o *resultOutbox) DropUnknown(commandID string, gen uint64) bool {
	total := o.droppedUnknown.Add(1)
	log.Warn("the server does not know this command; dropping its result",
		"commandId", commandID, "result_dropped_unknown_total", total)
	return o.Ack(commandID, gen)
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
// awaited (see awaitsAck). No lock is held while waiting or sending, so new
// results are stored, and acknowledgements handled, during a replay.
func (o *resultOutbox) Replay(send func(websocket.CommandResult) error, p pacer) {
	o.replay(func(string) bool { return true }, send, p)
}

// ReplayOnly is Replay for the results of these commands.
func (o *resultOutbox) ReplayOnly(commandIDs []string, send func(websocket.CommandResult) error, p pacer) {
	o.replay(func(id string) bool { return slices.Contains(commandIDs, id) }, send, p)
}

func (o *resultOutbox) replay(owed func(commandID string) bool, send func(websocket.CommandResult) error, p pacer) {
	o.lockDisk()
	if o.unreadable {
		o.scan() // try the skipped entries again
	}
	entries := slices.DeleteFunc(o.oldestFirst(), func(e storedEntry) bool { return !owed(e.id) })
	o.disk.Unlock()
	if len(entries) == 0 {
		return
	}
	sent := 0
	defer func() {
		log.Info("replayed stored command results", "sent", sent, "stored", len(entries))
	}()

	for _, e := range entries {
		o.lockDisk()
		meta, ok := o.lookup(e.id)
		if ok && o.expired(e.id, meta) {
			o.dropExpired(storedEntry{e.id, meta})
			ok = false
		}
		o.disk.Unlock()
		if !ok {
			continue
		}
		if p != nil && !p.wait(meta.size) {
			return
		}

		// Read after the wait: the entry may have been acknowledged or
		// replaced meanwhile.
		o.lockDisk()
		result, gen, ok := o.readEntry(e.id)
		o.disk.Unlock()
		if !ok {
			continue
		}
		if err := send(result); err != nil {
			if errors.Is(err, errReplayStopped) {
				return
			}
			log.Warn("failed to replay a stored command result", "commandId", e.id, "error", err.Error())
			continue
		}
		sent++
		if !o.awaitsAck(e.id) {
			o.Ack(e.id, gen)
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
