package heartbeat

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

const maxAssistRevisionEntries = 64

// The three account-key formats use hex, the win/mac/lin prefixes, SID's S,
// colons and hyphens. Preserve the exact spelling used for the account binding.
var assistRevisionOwnerKey = regexp.MustCompile(`^[0-9A-Fa-fSilmnw:-]{1,128}$`)
var assistRevisionDigest = regexp.MustCompile(`^[0-9a-f]{1,64}$`)

type assistRevision struct {
	OwnerKey string
	Revision string
}

func readAssistRevision(dec *json.Decoder) (assistRevision, bool) {
	// Validate each field's final JSON value when an object repeats a key.
	var fields struct {
		OwnerKey json.RawMessage `json:"ownerKey"`
		Revision json.RawMessage `json:"revision"`
	}
	var entry assistRevision
	valid := dec.Decode(&fields) == nil &&
		json.Unmarshal(fields.OwnerKey, &entry.OwnerKey) == nil && assistRevisionOwnerKey.MatchString(entry.OwnerKey) &&
		json.Unmarshal(fields.Revision, &entry.Revision) == nil && assistRevisionDigest.MatchString(entry.Revision)
	return entry, valid
}

// Keep the server's newest-first order and the last digest supplied for an owner.
func decodeAssistRevisions(raw json.RawMessage) (entries []assistRevision, warn bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, false
	}
	if raw[0] != '[' || !json.Valid(raw) {
		return nil, true
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if _, err := dec.Token(); err != nil {
		return nil, true
	}
	positions := make(map[string]int)
	for i := 0; i < maxAssistRevisionEntries && dec.More(); i++ {
		entry, ok := readAssistRevision(dec)
		if !ok {
			warn = true
			continue
		}
		if pos, ok := positions[entry.OwnerKey]; ok {
			entries[pos] = entry
		} else {
			positions[entry.OwnerKey] = len(entries)
			entries = append(entries, entry)
		}
	}
	return entries, warn || dec.More()
}

func (m *principalTokenManager) applyAssistRevisions(raw json.RawMessage) {
	if m == nil || len(raw) == 0 {
		return
	}
	entries, invalid := decodeAssistRevisions(raw)
	if len(entries) == 0 && !invalid {
		return
	}

	m.mu.Lock()
	warn := false
	if invalid {
		now := m.now()
		if !now.Before(m.nextRevisionWarning) {
			m.nextRevisionWarning = now.Add(10 * time.Minute)
			warn = true
		}
	}
	record := m.mintAllowed && len(entries) > 0
	if record {
		for _, entry := range slices.Backward(entries) {
			m.recordRevisionLocked(entry)
		}
	}
	m.mu.Unlock()
	if warn {
		log.Warn("Assist request revisions exceeded limits or contained invalid entries")
	}
	if record {
		m.poke()
	}
}

// revisionOwners orders the bounded cache from oldest update to newest.
func (m *principalTokenManager) recordRevisionLocked(entry assistRevision) {
	if pos := slices.Index(m.revisionOwners, entry.OwnerKey); pos >= 0 {
		m.revisionOwners = slices.Delete(m.revisionOwners, pos, pos+1)
	} else if len(m.revisionOwners) == maxAssistRevisionEntries {
		delete(m.latestRevisions, m.revisionOwners[0])
		m.revisionOwners = slices.Delete(m.revisionOwners, 0, 1)
	}
	m.latestRevisions[entry.OwnerKey] = entry.Revision
	m.revisionOwners = append(m.revisionOwners, entry.OwnerKey)
}

func (m *principalTokenManager) updateLeaseRevisionLocked(l *principalLease) {
	if l != nil {
		if revision, ok := m.latestRevisions[l.owner.key]; ok {
			l.revision = revision
		}
	}
}

// Called with c.delivery held. The credential frame and revision frame share
// the same ordered connection, including during credential refresh.
func (m *principalTokenManager) forwardAssistRevision(c *principalConnection) {
	m.mu.Lock()
	l := c.lease
	if l == nil || l.inflight || l.revision == "" || l.revision == c.lastRevision || !m.mintAllowed ||
		c.delivered == "" || c.delivered != l.issuance || !m.now().Before(l.expiresAt) || !eligibleForPrincipalToken(c.session) {
		m.mu.Unlock()
		return
	}
	revision := l.revision
	m.mu.Unlock()

	if err := c.session.SendNotify("", ipc.TypeAssistRequestsChanged, ipc.AssistRequestsChanged{Revision: revision}); err != nil {
		log.Warn("Assist request revision delivery failed")
		_ = c.session.Close()
		m.sessionClosed(c.session)
		return
	}
	m.mu.Lock()
	c.lastRevision = revision
	m.mu.Unlock()
}
