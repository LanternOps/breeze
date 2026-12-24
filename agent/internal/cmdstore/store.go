// Package cmdstore is the agent's durable record of the commands it accepted
// (#14621). A command's id is on disk before the command is queued or run, so
// after a restart or a dropped connection the agent can prove, per id, what it
// did with it.
//
// Everything lives in one private directory, commands/:
//
//	store.json      store id, agent id, and the sessions that opened the store
//	accept-<n>.log  one checksummed line per state change; the highest n counts
//	reserve         1 MiB held back for a full disk
//
// Beside it, commands.lock keeps the store to one process at a time.
//
// The store errs in one direction. If it may lack a command it accepted, it has
// a new store id and a new lineage, so that nothing is concluded from the gap.
// The one exception is an acknowledged command: its line expires after a day or
// past a count, and the store keeps its identity. The server has the result of
// such a command and never asks about it again, so all that is lost is the
// guard against an even later second delivery. Nothing else the store answers
// depends on the wall clock.
package cmdstore

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/securefs"
)

var log = logging.L("cmdstore")

const (
	dirName       = "commands"
	headerName    = "store.json"
	formatVersion = 1
	// maxTypeBytes bounds the one free-text field of a line.
	maxTypeBytes = 256
	// maxDamagedKept bounds the stores kept for diagnosis.
	maxDamagedKept = 3
)

var (
	// ErrNoDurableStore means there is no store to use: no durable directory,
	// one that cannot be made private, or a disk that cannot be written. The
	// agent then works as it did without a store.
	ErrNoDurableStore = errors.New("no durable command store")
	// ErrInUse, always together with ErrNoDurableStore, means another process
	// has the store open. Nothing on disk was changed.
	ErrInUse = errors.New("another process uses the command store")
	// ErrNotDurable means the state change is not on disk. A command whose
	// Accept returned it must not run.
	ErrNotDurable = errors.New("command store write is not durable")
	// ErrAlreadyRecorded means the id is known in a state that does not allow
	// the change. A command whose Accept returned it must not run.
	ErrAlreadyRecorded = errors.New("command is already recorded")
	// ErrInvalidCommand means the id is not a canonical UUID, or the type is
	// too long.
	ErrInvalidCommand = errors.New("command cannot be recorded")

	errClosed = errors.New("command store is closed")
	// errFull means there is no room for another line that may not be dropped.
	errFull = errors.New("command store is full")
)

// State is where a command is in its life on this agent.
type State string

const (
	StateAccepted State = "accepted"
	StateFinished State = "finished"
	StateAcked    State = "acked"
	// StateDisowned marks an id the agent told the server it never accepted.
	StateDisowned State = "disowned"
)

// Entry is what the store knows about one id.
type Entry struct {
	State State
	// Type is empty for an id recorded without one: disowned, or finished
	// after a rotation dropped its accepted line.
	Type string
	// DisownedFor is the reconcile request a disowned id is bound to, in lower
	// case.
	DisownedFor string
}

// ImportEntry is a command known from the agent's older on-disk records.
type ImportEntry struct {
	ID    string
	Type  string
	State State // StateAccepted or StateFinished
}

// Options are Open's optional settings.
type Options struct {
	// Now is the wall clock. Default time.Now.
	Now func() time.Time
	// Uptime is a clock that only moves forward and never faster than real
	// time. Default: monotonic time since the process started.
	Uptime func() time.Duration
	// Import lists commands known from older records. Called only when Open
	// creates a store, and not when that takes the place of another agent's;
	// entries it cannot use are skipped.
	Import func() []ImportEntry

	limits limits
}

// limits are the bounds of a store; tests lower them.
type limits struct {
	acked        int // acked lines kept by a compaction
	unacked      int // accepted, finished and disowned lines before a rotation
	lineage      int
	ackedAge     time.Duration
	disownedAge  time.Duration
	lineageAge   time.Duration
	compactBytes int64
	reserveBytes int64
	reserveRetry time.Duration
}

func defaultLimits() limits {
	return limits{
		acked: 20000, unacked: 20000, lineage: 256,
		ackedAge: 24 * time.Hour, disownedAge: 7 * 24 * time.Hour, lineageAge: 7 * 24 * time.Hour,
		compactBytes: 1 << 20, reserveBytes: 1 << 20, reserveRetry: time.Minute,
	}
}

// OpenReport names what Open found and did.
type OpenReport struct {
	Created  bool // there was no usable store, so a new one was started
	Imported int  // commands taken over from Options.Import
	// TornTailTruncated means the end of the log could not be read. The store
	// kept the rest, under a new store id and lineage.
	TornTailTruncated bool
	DamagedMovedAside bool
	AgentChanged      bool // the store belonged to another agent id
	Rotated           bool // over the line cap: new store id and lineage
	// MovedAsideTo is where a damaged or foreign store was put.
	MovedAsideTo string
}

type session struct {
	ID string `json:"id"`
	// Up is the store uptime when the session was last known to be current.
	Up int64 `json:"up"`
}

type header struct {
	Version   int       `json:"version"`
	StoreID   string    `json:"storeId"`
	AgentID   string    `json:"agentId"`
	CreatedAt time.Time `json:"createdAt"` // informational only
	Up        int64     `json:"up"`
	Lineage   []session `json:"lineage"` // newest last
}

// headerFile wraps the header with its checksum.
type headerFile struct {
	Store  json.RawMessage `json:"store"`
	CRC32C string          `json:"crc32c"`
}

func encodeHeader(h header) ([]byte, error) {
	body, err := json.Marshal(h)
	if err != nil {
		return nil, err
	}
	return json.Marshal(headerFile{Store: body, CRC32C: checksum(body)})
}

func decodeHeader(raw []byte) (header, error) {
	var file headerFile
	var h header
	if err := json.Unmarshal(raw, &file); err != nil {
		return h, err
	}
	if checksum(file.Store) != file.CRC32C {
		return h, errChecksum
	}
	if err := json.Unmarshal(file.Store, &h); err != nil {
		return h, err
	}
	if h.Version != formatVersion || h.StoreID == "" || len(h.Lineage) == 0 {
		return h, fmt.Errorf("unknown store format %d", h.Version)
	}
	return h, nil
}

// Store is safe for concurrent use, by one process. mu is held across the disk
// write of a state change, so two deliveries of one id cannot both find it
// absent. Identity, Degraded, Lookup, Unfinished and Preview do not take it, so
// they never wait for the disk.
type Store struct {
	dir     string
	agentID string
	now     func() time.Time
	uptime  func() time.Duration
	limits  limits
	lock    *os.File // held while the store is open

	identity atomic.Pointer[Identity]
	degraded atomic.Bool // the last write failed, or the store is closed

	mu        sync.Mutex
	storeID   string
	sessionID string
	createdAt time.Time
	lineage   []session
	records   map[string]record // changed only with recordsMu held as well
	unacked   int               // records that are not acked
	seq       uint64
	log       *logFile

	upBase  int64
	upStart time.Duration

	compactAt      int64
	reserveRetryAt int64

	stuck  bool // see errStuck
	closed bool

	// recordsMu guards records for readers without mu. It is taken after mu, and
	// never held across disk work.
	recordsMu sync.RWMutex
}

var processStart = time.Now()

// Open opens the store under root for agentID, or creates one, and appends a
// new session to its lineage before it returns. A store that is damaged or
// belongs to another agent id is moved aside. The store is locked against other
// processes until Close. Every error is ErrNoDurableStore.
func Open(root, agentID string, opts Options) (*Store, OpenReport, error) {
	s, report, err := open(root, agentID, opts)
	if err != nil {
		if s != nil {
			_ = s.release()
		}
		return nil, report, fmt.Errorf("%w: %w", ErrNoDurableStore, err)
	}
	return s, report, nil
}

func open(root, agentID string, opts Options) (*Store, OpenReport, error) {
	var report OpenReport
	if !filepath.IsAbs(root) {
		return nil, report, errors.New("no absolute root directory")
	}
	if strings.TrimSpace(agentID) == "" {
		return nil, report, errors.New("no agent id")
	}
	s := &Store{
		dir: filepath.Join(root, dirName), agentID: agentID,
		now: opts.Now, uptime: opts.Uptime, limits: opts.limits,
	}
	if s.now == nil {
		s.now = time.Now
	}
	if s.uptime == nil {
		s.uptime = func() time.Duration { return time.Since(processStart) }
	}
	if s.limits == (limits{}) {
		s.limits = defaultLimits()
	}
	s.upStart = s.uptime()
	// The random id a session gets must not be able to repeat, so a failing
	// random source is an error like any other.
	sessionID, err := newRandomID()
	if err != nil {
		return s, report, err
	}
	s.sessionID = sessionID

	err = s.takeLock(root)
	if errors.Is(err, os.ErrNotExist) { // no root yet, so nobody holds a lock in it
		if err = s.secureDir(root); err == nil {
			err = s.takeLock(root)
		}
	}
	if err != nil {
		return s, report, err
	}
	if err := s.secureDir(root); err != nil {
		return s, report, err
	}
	loaded, err := s.load(&report)
	var damage *damageError
	switch {
	case errors.As(err, &damage):
		log.Warn("command store is damaged; starting a new one", "dir", s.dir, "error", err.Error())
		report.DamagedMovedAside = true
		loaded = false
	case err != nil:
		return s, report, err
	case loaded && s.agentID != agentID:
		log.Warn("command store belongs to another agent id; starting a new one", "dir", s.dir)
		report.AgentChanged = true
		loaded = false
	}
	if report.DamagedMovedAside || report.AgentChanged {
		s.reset(agentID)
		report.TornTailTruncated = false
		if report.MovedAsideTo, err = s.moveAside(root); err != nil {
			return s, report, fmt.Errorf("move the unusable store aside: %w", err)
		}
	}
	if !loaded {
		if report.AgentChanged {
			opts.Import = nil // the older records are the other agent's as well
		}
		if err := s.create(opts.Import, &report); err != nil {
			return s, report, err
		}
	}
	if report.TornTailTruncated {
		if err := s.cutTail(); err != nil {
			return s, report, fmt.Errorf("replace a log with an unreadable end: %w", err)
		}
	} else {
		if err := s.appendSession(); err != nil {
			return s, report, fmt.Errorf("record the new session: %w", err)
		}
		if loaded {
			if err := s.compact(); err != nil && s.stuck {
				return s, report, err
			}
		}
	}
	if report.Rotated, err = s.makeRoom(); err != nil && s.stuck {
		return s, report, err
	}
	report.Rotated = report.Rotated && err == nil
	s.restoreReserve()
	return s, report, nil
}

// secureDir creates the store directory if needed and makes it private.
func (s *Store) secureDir(root string) error {
	if err := fault("dir.secure", s.dir); err != nil {
		return err
	}
	if err := securefs.EnsurePrivateDir(s.dir); err != nil {
		return err
	}
	if err := securefs.CheckPrivateDir(s.dir); err != nil {
		return err
	}
	return syncDir(root)
}

// damageError is a store whose content cannot be trusted, as opposed to one
// that cannot be reached.
type damageError struct{ err error }

func (e *damageError) Error() string { return e.err.Error() }
func (e *damageError) Unwrap() error { return e.err }

func damaged(format string, args ...any) error {
	return &damageError{fmt.Errorf(format, args...)}
}

// load reads the store in s.dir. It returns false without an error when there
// is none.
func (s *Store) load(report *OpenReport) (bool, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return false, err
	}
	var logs []int
	haveHeader := false
	for _, entry := range entries {
		n, isLog := logNumber(entry.Name())
		switch {
		case isLog:
			logs = append(logs, n)
		case entry.Name() == headerName:
			haveHeader = true
		case entry.Name() != reserveName:
			continue
		}
		if err := secureFile(filepath.Join(s.dir, entry.Name())); err != nil {
			return false, err
		}
	}
	slices.SortFunc(logs, func(a, b int) int { return b - a }) // newest first
	if !haveHeader {
		return false, s.checkUnborn(logs)
	}
	raw, err := readFile(filepath.Join(s.dir, headerName))
	if err != nil {
		return false, err
	}
	h, err := decodeHeader(raw)
	if err != nil {
		return false, damaged("header: %w", err)
	}
	for _, n := range logs {
		raw, err := readFile(filepath.Join(s.dir, logName(n)))
		if err != nil {
			return false, err
		}
		p, err := parseLog(raw)
		if err != nil {
			return false, damaged("log %d: %w", n, err)
		}
		if p.head.StoreID != h.StoreID {
			continue // left by a rotation that did not complete, or by one that did
		}
		if err := s.useLog(n, p); err != nil {
			return false, err
		}
		report.TornTailTruncated = p.torn
		s.storeID, s.agentID, s.createdAt, s.lineage = h.StoreID, h.AgentID, h.CreatedAt, h.Lineage
		s.upBase = max(h.Up, p.lastUp)
		s.removeLeftovers(n)
		return true, nil
	}
	return false, damaged("no log belongs to the header")
}

// checkUnborn judges logs found without a header. A creation writes log 1
// first, with any imported commands, so a log 1 to which nothing was appended
// is a creation that did not complete. Anything else is a store that lost its
// header.
func (s *Store) checkUnborn(logs []int) error {
	for _, n := range logs {
		raw, err := readFile(filepath.Join(s.dir, logName(n)))
		if err != nil {
			return err
		}
		if p, err := parseLog(raw); err != nil || n != 1 || p.torn || p.lastSeq != p.head.Seq {
			return damaged("log %d has no header", n)
		}
	}
	return nil
}

// readFile reads a store file. A disk that cannot return the bytes is damage.
// Any other failure (no file handles left, a file held open by another program)
// may pass, so it must not cost the store: Open fails and leaves it in place.
func readFile(path string) ([]byte, error) {
	err := fault("file.read", path)
	var raw []byte
	if err == nil {
		raw, err = os.ReadFile(path)
	}
	if err != nil && isMediaError(err) {
		return nil, damaged("read %s: %w", filepath.Base(path), err)
	}
	return raw, err
}

// useLog opens log n. A torn end stays in the file: see cutTail.
func (s *Store) useLog(n int, p parsedLog) error {
	l, err := openLog(s.dir, n, p.good)
	if err != nil {
		return err
	}
	s.log = l
	s.seq = p.lastSeq
	s.replaceRecords(nil)
	for _, rec := range p.records {
		s.setRecord(rec)
	}
	s.scheduleCompaction()
	return nil
}

// removeLeftovers deletes logs other than keep, and temporary files. Files
// that stay are ignored by load for the same reason they are leftovers.
func (s *Store) removeLeftovers(keep int) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		n, isLog := logNumber(entry.Name())
		if (isLog && n != keep) || strings.HasSuffix(entry.Name(), tmpSuffix) {
			_ = os.Remove(filepath.Join(s.dir, entry.Name()))
		}
	}
}

// reset forgets everything load put into s.
func (s *Store) reset(agentID string) {
	if s.log != nil {
		_ = s.log.f.Close()
	}
	s.replaceRecords(nil)
	s.log, s.lineage = nil, nil
	s.agentID, s.seq, s.upBase = agentID, 0, 0
}

// moveAside renames the store directory out of the way and recreates it empty.
func (s *Store) moveAside(root string) (string, error) {
	_ = os.Remove(s.reservePath()) // space, not evidence
	base := s.dir + ".damaged-" + s.now().UTC().Format("20060102T150405Z")
	target := base
	for i := 1; ; i++ {
		if _, err := os.Lstat(target); errors.Is(err, os.ErrNotExist) {
			break
		} else if err != nil {
			return "", err
		}
		target = fmt.Sprintf("%s-%d", base, i)
	}
	if err := fault("dir.aside", target); err != nil {
		return "", err
	}
	if err := os.Rename(s.dir, target); err != nil {
		return "", err
	}
	if err := s.secureDir(root); err != nil {
		return "", err
	}
	s.pruneDamaged(target)
	return target, nil
}

// pruneDamaged deletes all but the newest maxDamagedKept damaged stores. The
// one just moved aside always stays, whatever the clock says.
func (s *Store) pruneDamaged(newest string) {
	dirs, err := filepath.Glob(s.dir + ".damaged-*")
	if err != nil {
		return
	}
	dirs = slices.DeleteFunc(dirs, func(dir string) bool { return dir == newest })
	slices.Sort(dirs)
	for len(dirs) > maxDamagedKept-1 {
		_ = os.RemoveAll(dirs[0])
		dirs = dirs[1:]
	}
}

// create writes the first log of a new store. The store exists once
// appendSession writes the header.
func (s *Store) create(imports func() []ImportEntry, report *OpenReport) error {
	s.removeLeftovers(0)
	storeID, err := newRandomID()
	if err != nil {
		return err
	}
	s.storeID, s.createdAt, s.lineage = storeID, s.now().UTC(), nil
	s.replaceRecords(nil)
	if imports != nil {
		for _, entry := range imports() {
			s.importEntry(entry)
		}
	}
	recs := make([]record, 0, len(s.records))
	for _, rec := range s.records {
		recs = append(recs, rec)
	}
	slices.SortFunc(recs, bySeq)
	l, err := s.installLog(1, storeID, recs)
	if err != nil && s.releaseReserve() {
		l, err = s.installLog(1, storeID, recs)
	}
	if err != nil {
		return fmt.Errorf("create log: %w", err)
	}
	s.adopt(l, recs)
	report.Created, report.Imported = true, len(recs)
	return nil
}

// importEntry records an older command. A result on disk outweighs a record
// that the command started.
func (s *Store) importEntry(entry ImportEntry) {
	id, valid := canonicalID(entry.ID)
	if !valid || len(entry.Type) > maxTypeBytes || (entry.State != StateAccepted && entry.State != StateFinished) {
		log.Debug("skipped an older command record", "commandId", entry.ID, "state", string(entry.State))
		return
	}
	rec, known := s.records[id]
	if known {
		if rec.State == StateAccepted {
			rec.State = entry.State
		}
		if rec.Type == "" {
			rec.Type = entry.Type
		}
	} else {
		s.seq++
		rec = record{V: formatVersion, Seq: s.seq, ID: id, Type: entry.Type, State: entry.State, Up: s.upNow()}
	}
	s.setRecord(rec)
}

// appendSession puts this process's session at the end of the lineage, on
// disk. The session before it was current until now, so its age counts from
// here and not from when it started.
func (s *Store) appendSession() error {
	up := s.upNow()
	lineage := slices.Clone(s.lineage)
	if len(lineage) > 0 {
		lineage[len(lineage)-1].Up = up
	}
	lineage = slices.DeleteFunc(lineage, func(old session) bool {
		return up-old.Up > s.limits.lineageAge.Milliseconds()
	})
	lineage = append(lineage, session{ID: s.sessionID, Up: up})
	if extra := len(lineage) - s.limits.lineage; extra > 0 {
		lineage = lineage[extra:]
	}
	h := s.header()
	h.Lineage = lineage
	_, err := s.writeHeader(h)
	if err != nil && s.releaseReserve() {
		_, err = s.writeHeader(h)
	}
	if err != nil {
		return err
	}
	s.lineage = lineage
	s.publish()
	return nil
}

func (s *Store) header() header {
	return header{
		Version: formatVersion, StoreID: s.storeID, AgentID: s.agentID,
		CreatedAt: s.createdAt, Up: s.upNow(), Lineage: s.lineage,
	}
}

func (s *Store) writeHeader(h header) (landed bool, err error) {
	raw, err := encodeHeader(h)
	if err != nil {
		return false, err
	}
	return replaceFile(filepath.Join(s.dir, headerName), raw)
}

// upNow is the store's own clock: the time processes have had it open, in
// milliseconds. Time while the agent is off, or lost in a crash, is not
// counted, so it can only keep a line or a session longer than its age says.
func (s *Store) upNow() int64 {
	return s.upBase + max(0, (s.uptime()-s.upStart).Milliseconds())
}

// canonicalID returns the form in which the store keeps and compares a UUID:
// lower case, whatever the case it came in.
func canonicalID(id string) (string, bool) {
	if len(id) != 36 { // uuid.Parse also takes braces, a urn prefix and no dashes
		return "", false
	}
	parsed, err := uuid.Parse(id)
	return parsed.String(), err == nil
}

func (s *Store) setRecord(rec record) {
	if prev, ok := s.records[rec.ID]; ok && prev.State != StateAcked {
		s.unacked--
	}
	if rec.State != StateAcked {
		s.unacked++
	}
	s.recordsMu.Lock()
	defer s.recordsMu.Unlock()
	s.records[rec.ID] = rec
}

// replaceRecords makes recs the whole index, in one step for a reader.
func (s *Store) replaceRecords(recs []record) {
	index, unacked := make(map[string]record, len(recs)), 0
	for _, rec := range recs {
		index[rec.ID] = rec
		if rec.State != StateAcked {
			unacked++
		}
	}
	s.unacked = unacked
	s.recordsMu.Lock()
	defer s.recordsMu.Unlock()
	s.records = index
}

// peek is a reader's look at one record. id is in canonical form.
func (s *Store) peek(id string) (record, bool) {
	s.recordsMu.RLock()
	defer s.recordsMu.RUnlock()
	rec, ok := s.records[id]
	return rec, ok
}

func (s *Store) noteStuck(err error) {
	if errors.Is(err, errStuck) {
		s.stuck = true
		s.degraded.Store(true)
		log.Error("command store stops recording until the agent restarts", "error", err.Error())
	}
}

// usable reports why nothing can be recorded, if so.
func (s *Store) usable() error {
	switch {
	case s.closed:
		return errClosed
	case s.stuck:
		return errStuck
	}
	return nil
}

// stamp gives rec the next sequence number and the current time.
func (s *Store) stamp(rec record) record {
	s.seq++
	rec.V, rec.Seq, rec.Up, rec.At = formatVersion, s.seq, s.upNow(), 0
	if rec.State == StateAcked {
		rec.At = s.now().UnixMilli()
	}
	return rec
}

// write appends a stamped rec to the log. It returns nil only once rec is on
// disk.
func (s *Store) write(rec record) error {
	if err := s.usable(); err != nil {
		return err
	}
	line, err := encodeLine(rec)
	if err != nil {
		return err
	}
	if err := s.log.append(line); err != nil {
		if !s.degraded.Swap(true) {
			log.Warn("command store cannot write", "error", err.Error())
		}
		return err
	}
	if s.degraded.Swap(false) {
		log.Info("command store can write again")
	}
	return nil
}

// tidy runs after a durable append. Nothing in it can undo that append.
func (s *Store) tidy() {
	if s.log.size > s.compactAt {
		if err := s.compact(); err != nil {
			log.Warn("command store compaction failed", "error", err.Error())
		}
	}
	s.restoreReserve()
}

// Lookup returns what is recorded for id. It never waits: a change whose write
// has not returned yet is not there.
func (s *Store) Lookup(id string) (Entry, bool) {
	id, _ = canonicalID(id)
	rec, ok := s.peek(id)
	return Entry{State: rec.State, Type: rec.Type, DisownedFor: rec.DisownedFor}, ok
}

// Accept records that the agent takes on command id. The command may be queued
// or run only if the error is nil. On a full disk it gives up the reserved
// space once, so that a command that frees space can still be accepted.
//
// It returns the store's identity after the call, also with an error. If its
// SessionID is not the one the server was told, the store has rotated, and the
// agent must reconnect to announce the new one.
func (s *Store) Accept(id, typ string) (Identity, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.accept(id, typ)
	return s.Identity(), err
}

func (s *Store) accept(rawID, typ string) error {
	id, valid := canonicalID(rawID)
	if !valid || len(typ) > maxTypeBytes {
		return fmt.Errorf("%w: id %q", ErrInvalidCommand, rawID)
	}
	if prev, ok := s.records[id]; ok {
		return fmt.Errorf("%w: %s", ErrAlreadyRecorded, prev.State)
	}
	err := s.addAccepted(id, typ)
	if err != nil && s.usable() == nil && s.releaseReserve() {
		err = s.addAccepted(id, typ)
	}
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNotDurable, err)
	}
	s.tidy()
	return nil
}

func (s *Store) addAccepted(id, typ string) error {
	if _, err := s.makeRoom(); err != nil {
		return err
	}
	rec := s.stamp(record{ID: id, Type: typ, State: StateAccepted})
	if err := s.write(rec); err != nil {
		return err
	}
	s.setRecord(rec)
	return nil
}

// Finish records that command id ended and its result is stored. An id that a
// rotation dropped is recorded anew, which can rotate the store again, so
// Finish returns the identity as Accept does.
func (s *Store) Finish(id string) (Identity, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.advance(id, StateFinished)
	return s.Identity(), err
}

// Acked records that the server has the result of command id. It never changes
// the store's identity.
func (s *Store) Acked(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.advance(id, StateAcked)
}

// advance moves an id forward to finished or acked. If the write fails, the
// process still remembers it and the next compaction writes it: forgetting it
// could only make a duplicate look like a running or a new command.
func (s *Store) advance(rawID string, to State) error {
	id, valid := canonicalID(rawID)
	if !valid {
		return fmt.Errorf("%w: id %q", ErrInvalidCommand, rawID)
	}
	prev, known := s.records[id]
	switch {
	case prev.State == StateDisowned:
		return fmt.Errorf("%w: %s", ErrAlreadyRecorded, prev.State)
	case prev.State == to && !prev.unsaved, prev.State == StateAcked && to == StateFinished:
		return nil
	case s.closed:
		return fmt.Errorf("%w: %w", ErrNotDurable, errClosed)
	}
	var err error
	// Only an unlisted id adds a line. It may be listed by now, but only here in
	// memory, by an earlier try that found no room.
	if to == StateFinished && (!known || prev.unsaved && s.unacked > s.limits.unacked) {
		_, err = s.makeRoom()
	}
	rec := s.stamp(record{ID: id, Type: prev.Type, State: to})
	if err == nil {
		err = s.write(rec)
	}
	rec.unsaved = err != nil
	s.setRecord(rec)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNotDurable, err)
	}
	s.tidy()
	return nil
}

// Disown records, for reconcile request requestID, that the agent never
// accepted id. The agent may say so to the server only if the error is nil, and
// only under the identity returned with it: if the server was told another
// store id, the answer is "indeterminate".
//
// Disown never rotates the store. When the store is full, it is refused.
func (s *Store) Disown(id, requestID string) (Identity, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.disown(id, requestID); err != nil {
		return Identity{}, err
	}
	return s.Identity(), nil
}

func (s *Store) disown(rawID, rawRequest string) error {
	id, valid := canonicalID(rawID)
	request, validRequest := canonicalID(rawRequest)
	if !valid || !validRequest {
		return fmt.Errorf("%w: id %q, request %q", ErrInvalidCommand, rawID, rawRequest)
	}
	if err := s.usable(); err != nil {
		return fmt.Errorf("%w: %w", ErrNotDurable, err)
	}
	if prev, ok := s.records[id]; ok {
		if prev.State == StateDisowned && prev.DisownedFor == request {
			return nil
		}
		return fmt.Errorf("%w: %s", ErrAlreadyRecorded, prev.State)
	}
	err := s.purge()
	rec := s.stamp(record{ID: id, State: StateDisowned, DisownedFor: request})
	if err == nil {
		err = s.write(rec)
	}
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNotDurable, err)
	}
	s.setRecord(rec)
	s.tidy()
	return nil
}

// Recover finds out whether the disk takes writes again after one failed, and
// writes what that one left behind. Without it only the next command shows that.
// It keeps the store's identity, and does nothing to a store that is not
// degraded. It waits for the disk.
func (s *Store) Recover() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.usable(); err != nil {
		return err
	}
	if !s.Degraded() {
		return nil
	}
	// The header first: whichever of the two versions stays after a failure says
	// the same. A compaction that fails half way can leave the store stuck, so it
	// is not tried on a disk that has not just taken a write.
	if _, err := s.writeHeader(s.header()); err != nil {
		return err
	}
	if err := s.compact(); err != nil {
		return err
	}
	s.degraded.Store(false)
	log.Info("command store can write again")
	s.restoreReserve()
	return nil
}

// Close stops recording and lets another process open the store. Closing twice
// is not an error.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	s.degraded.Store(true)
	// Saves only how long the store was open, so failure costs nothing but a
	// longer retention.
	if !s.stuck {
		if _, err := s.writeHeader(s.header()); err != nil {
			log.Debug("command store uptime was not saved", "error", err.Error())
		}
	}
	return s.release()
}
