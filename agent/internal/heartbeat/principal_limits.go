package heartbeat

import (
	"slices"
	"time"
)

const (
	principalRateWindow      = time.Hour
	principalHourlyBudget    = 48
	principalNewOwnerBudget  = 24
	principalOwnerNewBudget  = 4
	principalOwnerInterval   = 10 * time.Second
	principalOwnerStateLimit = 128
)

type principalOwnerAttempt struct {
	at          time.Time
	newIssuance bool
}

// Quota and retry history belong to the account, including between connections.
// All fields and both rolling windows are protected by the manager mutex.
type principalOwnerState struct {
	attempts                       []principalOwnerAttempt
	failures                       int
	unavailable                    bool // the last failure was the server not answering
	retryAt, serverUntil, lastUsed time.Time
}

func (s *principalOwnerState) resetFailures() {
	s.failures = 0
	s.unavailable = false
	s.retryAt = time.Time{}
}

func (s *principalOwnerState) recordFailure(now time.Time) {
	s.failures++
	s.unavailable = false
	s.retryAt = now.Add(doublingBackoff(s.failures, principalMintRetryMin, principalMintRetryMax))
}

func (s *principalOwnerState) trim(now time.Time) {
	cut := now.Add(-principalRateWindow)
	for len(s.attempts) > 0 && !s.attempts[0].at.After(cut) {
		s.attempts = s.attempts[1:]
	}
}

func (s *principalOwnerState) permits(now time.Time, newIssuance bool) bool {
	s.trim(now)
	if now.Before(s.retryAt) || now.Before(s.serverUntil) {
		return false
	}
	if n := len(s.attempts); n > 0 && now.Sub(s.attempts[n-1].at) < principalOwnerInterval {
		return false
	}
	if newIssuance {
		newCount := 0
		for _, a := range s.attempts {
			if a.newIssuance {
				newCount++
			}
		}
		return newCount < principalOwnerNewBudget
	}
	return true
}

func (s *principalOwnerState) rateLimited(now time.Time, delay time.Duration) {
	s.trim(now)
	if delay >= 0 {
		s.serverUntil = now.Add(delay)
	} else if len(s.attempts) > 0 {
		s.serverUntil = s.attempts[0].at.Add(principalRateWindow)
	} else {
		s.serverUntil = now.Add(principalRateWindow)
	}
}

func (m *principalTokenManager) evictableLocked(key string, s *principalOwnerState, now time.Time) bool {
	return m.leases[key] == nil && now.Sub(s.lastUsed) >= principalRateWindow && !now.Before(s.serverUntil)
}

func (m *principalTokenManager) pruneOwnerStatesLocked(now time.Time) {
	for key, s := range m.ownerStates {
		if m.evictableLocked(key, s, now) {
			delete(m.ownerStates, key)
		}
	}
}

func (m *principalTokenManager) stateForAttemptLocked(key string, now time.Time) *principalOwnerState {
	if s := m.ownerStates[key]; s != nil {
		return s
	}
	if len(m.ownerStates) >= principalOwnerStateLimit {
		var oldest *principalOwnerState
		var victim string
		for k, s := range m.ownerStates {
			if m.evictableLocked(k, s, now) && (oldest == nil || s.lastUsed.Before(oldest.lastUsed)) {
				victim, oldest = k, s
			}
		}
		if oldest == nil {
			return nil
		}
		delete(m.ownerStates, victim)
	}
	s := &principalOwnerState{lastUsed: now}
	m.ownerStates[key] = s
	return s
}

func (l *principalLease) needsNewIssuance(now time.Time) bool {
	return l.token == nil || !now.Before(l.expiresAt)
}

func (m *principalTokenManager) mintBudgetAvailableLocked(l *principalLease, now time.Time) bool {
	newIssuance := l.needsNewIssuance(now)
	if s := m.ownerStates[l.owner.key]; s != nil && !s.permits(now, newIssuance) {
		return false
	}
	cut := now.Add(-principalRateWindow)
	for len(m.attempts) > 0 && !m.attempts[0].After(cut) {
		m.attempts = m.attempts[1:]
	}
	limit := principalHourlyBudget
	if newIssuance {
		limit = principalNewOwnerBudget
	}
	return len(m.attempts) < limit
}

// Reserve immediately before dispatch so concurrent owners share one device ceiling.
func (m *principalTokenManager) reserveAttemptLocked(l *principalLease, now time.Time) *principalOwnerState {
	if !m.mintBudgetAvailableLocked(l, now) {
		return nil
	}
	s := m.stateForAttemptLocked(l.owner.key, now)
	if s != nil {
		s.lastUsed = now
		s.attempts = append(s.attempts, principalOwnerAttempt{at: now, newIssuance: l.needsNewIssuance(now)})
		m.attempts = append(m.attempts, now)
	}
	return s
}

// The API did not take the attempt: a route-level deferral returned before
// HTTP, or the server did not answer. Release this owner's single
// in-flight reservation and one matching timestamp from the device window.
func (m *principalTokenManager) refundAttemptLocked(s *principalOwnerState, start time.Time) {
	if n := len(s.attempts); n > 0 && s.attempts[n-1].at.Equal(start) {
		s.attempts = s.attempts[:n-1]
	}
	if i := slices.IndexFunc(m.attempts, start.Equal); i >= 0 {
		m.attempts = slices.Delete(m.attempts, i, i+1)
	}
}
