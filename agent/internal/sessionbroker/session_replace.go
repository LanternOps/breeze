package sessionbroker

import (
	"errors"
	"fmt"
)

// ErrHelperReplacing refuses work for a helper that is about to be terminated
// and replaced (#12624). Nothing was sent: the caller can try again with the
// new helper.
var ErrHelperReplacing = errors.New("this session's helper is being replaced; try again in a few seconds")

// BeginReplacement stops this session taking work, unless a caller still waits
// for an answer. Both are decided under one lock, so a command is either waited
// for or refused, never sent to a process that is about to end.
func (s *Session) BeginReplacement() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.commandWaitsLocked() {
		return false
	}
	s.replacing = true
	return true
}

// CancelReplacement lets the session take work again: its helper stays.
func (s *Session) CancelReplacement() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.replacing = false
}

// BeingReplaced reports whether the session refuses work because its helper is
// being replaced. It stays true once that helper is gone.
func (s *Session) BeingReplaced() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.replacing
}

// HasPendingCommand reports whether a caller still waits for an answer from
// this helper.
func (s *Session) HasPendingCommand() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.commandWaitsLocked()
}

func (s *Session) commandWaitsLocked() bool {
	for _, p := range s.pending {
		if !p.discard {
			return true
		}
	}
	return false
}

// refusesWorkLocked says why no new command may be sent, or nil.
func (s *Session) refusesWorkLocked() error {
	if s.replacing {
		return ErrHelperReplacing
	}
	if s.closed {
		return fmt.Errorf("session closed")
	}
	return nil
}
