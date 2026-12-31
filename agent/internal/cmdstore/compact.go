package cmdstore

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
)

// errStuck means the disk may hold either of two versions of the store and the
// process could not settle which. Writing on would risk recording commands in
// the one that is not read back, so the store records nothing until reopened.
var errStuck = errors.New("command store cannot tell which log is current")

// installLog writes a complete new log n of storeID holding recs, and opens
// it. If it fails, no log n is left behind; when even that cannot be made
// sure, the error is errStuck.
func (s *Store) installLog(n int, storeID string, recs []record) (*logFile, error) {
	var buf bytes.Buffer
	line, err := encodeLine(prologue{V: formatVersion, StoreID: storeID, Seq: s.seq, Up: s.upNow()})
	if err != nil {
		return nil, err
	}
	buf.Write(line)
	for _, rec := range recs {
		if line, err = encodeLine(rec); err != nil {
			return nil, err
		}
		buf.Write(line)
	}
	path := filepath.Join(s.dir, logName(n))
	landed, err := replaceFile(path, buf.Bytes())
	if err == nil {
		var l *logFile
		if err = fault("log.open", path); err == nil {
			l, err = openLog(s.dir, n, int64(buf.Len()))
		}
		if err == nil {
			return l, nil
		}
	}
	if landed {
		err = errors.Join(err, s.removeLog(path))
	}
	return nil, err
}

// removeLog durably removes a log that must not be read back.
func (s *Store) removeLog(path string) error {
	err := fault("log.remove", path)
	if err == nil {
		err = os.Remove(path)
	}
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if err == nil {
		err = syncDir(s.dir)
	}
	if err != nil {
		return fmt.Errorf("%w: %w", errStuck, err)
	}
	return nil
}

// survivors returns, in log order, the lines a compaction keeps. Only acked
// and disowned lines ever expire.
func (s *Store) survivors() []record {
	var acked, keep []record
	for _, rec := range s.records {
		switch {
		case s.expired(rec):
		case rec.State == StateAcked:
			acked = append(acked, rec)
		default:
			keep = append(keep, rec)
		}
	}
	slices.SortFunc(acked, bySeq)
	if extra := len(acked) - s.limits.acked; extra > 0 {
		acked = acked[extra:]
	}
	keep = append(keep, acked...)
	slices.SortFunc(keep, bySeq)
	return keep
}

func (s *Store) expired(rec record) bool {
	switch rec.State {
	case StateAcked:
		return s.now().UnixMilli()-rec.At > s.limits.ackedAge.Milliseconds()
	case StateDisowned:
		return s.upNow()-rec.Up > s.limits.disownedAge.Milliseconds()
	default:
		return false
	}
}

func bySeq(a, b record) int { return cmp.Compare(a.Seq, b.Seq) }

// adopt makes l, holding recs, the current log and drops the previous one. A
// previous log that cannot be deleted is ignored and removed at the next open:
// its number is lower, or its store id differs.
func (s *Store) adopt(l *logFile, recs []record) {
	if s.log != nil {
		_ = s.log.f.Close()
		_ = os.Remove(s.log.path)
	}
	s.log = l
	saved := slices.Clone(recs)
	for i := range saved {
		saved[i].unsaved = false
	}
	s.replaceRecords(saved)
	s.scheduleCompaction()
}

// scheduleCompaction waits for the log to double, so that a log whose lines
// are all live is not rewritten on every append.
func (s *Store) scheduleCompaction() {
	s.compactAt = max(s.limits.compactBytes, 2*s.log.size)
}

// compact rewrites the live lines into a new log. On failure the current log
// stays in use.
func (s *Store) compact() error {
	recs := s.survivors()
	l, err := s.installLog(s.log.n+1, s.storeID, recs)
	if err != nil {
		s.noteStuck(err)
		s.scheduleCompaction()
		return err
	}
	s.adopt(l, recs)
	return nil
}

// purge makes room for one more line that may not be dropped silently, by
// compacting away expired ones. If that cannot be enough, it returns errFull
// and leaves the store as it is.
func (s *Store) purge() error {
	if err := s.usable(); err != nil {
		return err
	}
	if s.unacked < s.limits.unacked {
		return nil
	}
	lines := s.unacked
	for _, rec := range s.records {
		if rec.State != StateAcked && s.expired(rec) {
			lines--
		}
	}
	if lines >= s.limits.unacked {
		return errFull
	}
	if err := s.compact(); err != nil {
		s.degraded.Store(true)
		return err
	}
	return nil
}

// makeRoom is purge, but rotates a full store.
func (s *Store) makeRoom() (rotated bool, err error) {
	if err := s.purge(); !errors.Is(err, errFull) {
		return false, err
	}
	if err := s.rotate(); err != nil {
		s.degraded.Store(true)
		return false, err
	}
	return true, nil
}

// rotate makes room by dropping lines, which a new identity makes safe. It
// keeps half the cap: commands still running first, because a second delivery
// of those must not run, then disowned ids, then the newest finished ones,
// whose results are kept outside this store.
func (s *Store) rotate() error {
	priority := map[State]int{StateAcked: 0, StateAccepted: 1, StateDisowned: 2, StateFinished: 3}
	recs := s.survivors()
	total, acked := len(recs), 0
	for _, rec := range recs {
		if rec.State == StateAcked {
			acked++
		}
	}
	slices.SortFunc(recs, func(a, b record) int {
		return cmp.Or(cmp.Compare(priority[a.State], priority[b.State]), cmp.Compare(b.Seq, a.Seq))
	})
	recs = recs[:min(total, acked+s.limits.unacked/2)]
	slices.SortFunc(recs, bySeq)
	if err := s.renew(recs); err != nil {
		return err
	}
	log.Warn("command store passed its line cap; started a new store",
		"dropped", total-len(recs), "kept", len(recs))
	return nil
}

// cutTail replaces a log whose end could not be read by what could be read of
// it. The missing bytes may be a line that never reached the disk whole, but
// also durable lines, so the rest goes on under a new identity. Until that is
// on disk, the old log keeps its unreadable end: without it, a crash in between
// would leave a store that looks whole under the old identity.
func (s *Store) cutTail() error {
	err := s.renew(s.survivors())
	if err != nil && !s.stuck && s.releaseReserve() {
		err = s.renew(s.survivors())
	}
	return err
}

// Renew gives the store a new id, session and lineage and keeps its lines, so
// that nothing handed to an earlier session is ever answered from it. It is for
// an agent that could not record a command, and may have run it all the same. nil
// also means that the disk takes writes: Renew always makes some. It waits for
// the disk.
func (s *Store) Renew() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.usable(); err != nil {
		return err
	}
	// The header as it is first, for the same reason as in Recover.
	_, err := s.writeHeader(s.header())
	if err == nil {
		err = s.renew(s.survivors())
	}
	if err != nil {
		s.degraded.Store(true)
		return err
	}
	s.degraded.Store(false)
	s.restoreReserve()
	return nil
}

// renew replaces the store by one with a new id, session and lineage that
// holds recs, so that nothing handed to an earlier session is ever answered
// from it. That is what makes it safe to lack lines.
func (s *Store) renew(recs []record) error {
	storeID, err := newRandomID()
	if err != nil {
		return err
	}
	sessionID, err := newRandomID()
	if err != nil {
		return err
	}
	l, err := s.installLog(s.log.n+1, storeID, recs)
	if err != nil {
		s.noteStuck(err)
		return err
	}
	h := header{
		Version: formatVersion, StoreID: storeID, AgentID: s.agentID,
		CreatedAt: s.now().UTC(), Up: s.upNow(),
		Lineage: []session{{ID: sessionID, Up: s.upNow()}},
	}
	// The header names the store id, so writing it is the moment of change:
	// until then the new log is ignored, after it the old one is.
	landed, err := s.writeHeader(h)
	if err != nil {
		_ = l.f.Close()
		if landed {
			err = errors.Join(errStuck, err) // keep both logs
		} else {
			err = errors.Join(err, s.removeLog(l.path))
		}
		s.noteStuck(err)
		return err
	}
	s.storeID, s.sessionID, s.createdAt, s.lineage = h.StoreID, sessionID, h.CreatedAt, h.Lineage
	s.publish()
	s.adopt(l, recs)
	return nil
}
