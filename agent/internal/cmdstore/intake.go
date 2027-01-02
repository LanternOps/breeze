package cmdstore

import (
	"fmt"
	"slices"
)

// IntakeDecision says what to do with one delivery of a command.
type IntakeDecision int

const (
	// NotDurable: the command is not recorded, so this delivery must not run on
	// the store's word. It comes with an error. It is the zero value, so that a
	// decision nobody made does not run anything.
	NotDurable IntakeDecision = iota
	// Run: the id was unknown and is now recorded as accepted.
	Run
	// RunRedelivery: this is the re-send the id was disowned for, and it is now
	// recorded as accepted.
	RunRedelivery
	// DuplicateRunning: accepted before, and no result yet.
	DuplicateRunning
	// ReplayResult: finished before, and the server has not acknowledged the
	// result.
	ReplayResult
	// DuplicateDone: finished and acknowledged, or known as a command of
	// another type. There is nothing to answer.
	DuplicateDone
	// IgnoreDisowned: the agent told the server that it never accepted this id
	// and this is not the re-send bound to that answer, or it is a re-send of an
	// id the store did not disown. Nothing may be sent: a result would end the
	// command before its re-send arrives.
	IgnoreDisowned
)

func (d IntakeDecision) String() string {
	names := []string{"not durable", "run", "run re-send", "duplicate, running", "duplicate, replay the result",
		"duplicate, done", "ignore"}
	if d < 0 || int(d) >= len(names) {
		return fmt.Sprintf("decision %d", int(d))
	}
	return names[d]
}

// Intake decides what to do with one delivery of command id, and records it as
// accepted if it is to run, in one step: of any number of deliveries, on any
// number of paths, one gets Run. redeliveryOf is the request a re-send is bound
// to, empty for an ordinary delivery.
//
// Like Accept it returns the store's identity after the call, also with an
// error, and gives up the reserved space on a full disk. It waits for the disk.
func (s *Store) Intake(id, typ, redeliveryOf string) (IntakeDecision, Identity, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	decision, err := s.intake(id, typ, redeliveryOf)
	return decision, s.Identity(), err
}

func (s *Store) intake(rawID, typ, redeliveryOf string) (IntakeDecision, error) {
	id, decision := s.decide(rawID, typ, redeliveryOf)
	var err error
	switch decision {
	case NotDurable:
		err = fmt.Errorf("%w: id %q", ErrInvalidCommand, rawID)
	case Run:
		err = s.accept(id, typ)
	case RunRedelivery:
		err = s.acceptRedelivery(id, typ)
	}
	if err != nil {
		return NotDurable, err
	}
	return decision, nil
}

// Preview is what Intake would decide now, without recording anything and
// without waiting for the disk. Run and RunRedelivery mean only that nothing
// recorded speaks against it. NotDurable means that the store cannot hold such a
// command.
func (s *Store) Preview(id, typ, redeliveryOf string) IntakeDecision {
	_, decision := s.decide(id, typ, redeliveryOf)
	return decision
}

func (s *Store) decide(rawID, typ, redeliveryOf string) (id string, decision IntakeDecision) {
	id, valid := canonicalID(rawID)
	if !valid || len(typ) > maxTypeBytes {
		return id, NotDurable
	}
	rec, known := s.peek(id)
	switch {
	case !known && redeliveryOf != "":
		return id, IgnoreDisowned
	case !known:
		return id, Run
	case rec.State == StateDisowned:
		if request, ok := canonicalID(redeliveryOf); !ok || request != rec.DisownedFor {
			return id, IgnoreDisowned
		}
		return id, RunRedelivery
	case rec.Type != "" && rec.Type != typ:
		log.Warn("a command id arrived again with another type; not running it",
			"commandId", id, "recordedType", rec.Type, "type", typ)
		return id, DuplicateDone
	case rec.State == StateAccepted:
		return id, DuplicateRunning
	case rec.State == StateFinished:
		return id, ReplayResult
	default:
		return id, DuplicateDone
	}
}

// acceptRedelivery turns a disowned id into an accepted one. It takes the place
// of a line that may not be dropped either, so it needs no room.
func (s *Store) acceptRedelivery(id, typ string) error {
	write := func() error {
		rec := s.stamp(record{ID: id, Type: typ, State: StateAccepted})
		err := s.write(rec)
		if err == nil {
			s.setRecord(rec)
		}
		return err
	}
	err := write()
	if err != nil && s.usable() == nil && s.releaseReserve() {
		err = write()
	}
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNotDurable, err)
	}
	s.tidy()
	return nil
}

// CommandRef names a recorded command.
type CommandRef struct{ ID, Type string }

// Unfinished lists the commands recorded as accepted, oldest first. Called
// before this process accepts any, these are the ones an earlier process took
// on and stored no result for. It never waits.
func (s *Store) Unfinished() []CommandRef {
	var recs []record
	s.recordsMu.RLock()
	for _, rec := range s.records {
		if rec.State == StateAccepted {
			recs = append(recs, rec)
		}
	}
	s.recordsMu.RUnlock()
	slices.SortFunc(recs, bySeq)
	refs := make([]CommandRef, len(recs))
	for i, rec := range recs {
		refs[i] = CommandRef{ID: rec.ID, Type: rec.Type}
	}
	return refs
}
