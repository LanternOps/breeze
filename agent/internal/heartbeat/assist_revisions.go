package heartbeat

import (
	"bytes"
	"encoding/json"
	"unicode"

	"github.com/breeze-rmm/agent/internal/ipc"
)

const maxAssistRevisionEntries = 64

func validAssistRevisionField(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for _, r := range s {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

type assistRevisionBlock struct {
	byOwner  map[string]string
	complete bool
}

// A complete snapshot also identifies owners whose last request was removed.
func (b *assistRevisionBlock) update(l *principalLease) {
	if revision, present := b.byOwner[l.owner.key]; present || b.complete {
		l.revision = revision
	}
}

// Decode at most the first 64 entries. The optional block has its own
// validation so the rest of the heartbeat can be processed independently.
func decodeAssistRevisions(raw json.RawMessage) assistRevisionBlock {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if token, err := dec.Token(); err != nil || token != json.Delim('[') {
		return assistRevisionBlock{}
	}
	revisions := make(map[string]string)
	valid := true
	for i := 0; i < maxAssistRevisionEntries && dec.More(); i++ {
		var entry struct {
			OwnerKey string `json:"ownerKey"`
			Revision string `json:"revision"`
		}
		if err := dec.Decode(&entry); err != nil || !validAssistRevisionField(entry.OwnerKey) || !validAssistRevisionField(entry.Revision) {
			valid = false
			continue
		}
		revisions[entry.OwnerKey] = entry.Revision
	}
	return assistRevisionBlock{byOwner: revisions, complete: valid && !dec.More()}
}

func (m *principalTokenManager) applyAssistRevisions(raw json.RawMessage) {
	if m == nil || len(raw) == 0 {
		return
	}
	block := decodeAssistRevisions(raw)
	if !block.complete {
		log.Warn("Assist request revisions exceeded limits or contained invalid entries")
		if len(block.byOwner) == 0 {
			return
		}
	}
	m.syncConnections(&block)
	m.poke()
}

// Called with c.delivery held. The credential frame and revision frame share
// the same ordered connection, including during credential refresh.
func (m *principalTokenManager) forwardAssistRevision(c *principalConnection) {
	m.mu.Lock()
	l := c.lease
	if l == nil || l.revision == "" || l.revision == c.lastRevision || !m.mintAllowed ||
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
