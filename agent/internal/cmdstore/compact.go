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
	wall, up := s.now().UnixMilli(), s.upNow()
	var acked, keep []record
	for _, rec := range s.records {
		switch rec.State {
		case StateAcked:
			if wall-rec.At <= s.limits.ackedAge.Milliseconds() {
				acked = append(acked, rec)
			}
		case StateDisowned:
			if up-rec.Up <= s.limits.disownedAge.Milliseconds() {
				keep = append(keep, rec)
			}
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
	s.records = make(map[string]record, len(recs))
	s.unacked = 0
	for _, rec := range recs {
		rec.unsaved = false
		s.setRecord(rec)
	}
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

// makeRoom keeps the lines that may not be dropped silently under their cap:
// first by compaction, then by rotation.
func (s *Store) makeRoom() (rotated bool, err error) {
	if s.unacked < s.limits.unacked {
		return false, nil
	}
	if err := s.compact(); err != nil {
		return false, err
	}
	if s.unacked < s.limits.unacked {
		return false, nil
	}
	return true, s.rotate()
}

// rotate replaces the store by one with a new id, session and lineage, so that
// nothing handed to an earlier session is ever answered from it. That is what
// makes it safe to drop lines. It keeps half the cap: commands still running
// first, because a second delivery of those must not run, then disowned ids,
// then the newest finished ones, whose results are kept outside this store.
func (s *Store) rotate() error {
	priority := map[State]int{StateAcked: 0, StateAccepted: 1, StateDisowned: 2, StateFinished: 3}
	recs := s.survivors()
	total := len(recs)
	slices.SortFunc(recs, func(a, b record) int {
		return cmp.Or(cmp.Compare(priority[a.State], priority[b.State]), cmp.Compare(b.Seq, a.Seq))
	})
	acked := total - s.unacked
	recs = recs[:min(total, acked+s.limits.unacked/2)]
	slices.SortFunc(recs, bySeq)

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
	// The header names the store id, so writing it is the moment of rotation:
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
	log.Warn("command store passed its line cap; started a new store",
		"dropped", total-len(recs), "kept", len(recs))
	s.storeID, s.sessionID, s.createdAt, s.lineage = h.StoreID, sessionID, h.CreatedAt, h.Lineage
	s.adopt(l, recs)
	return nil
}
