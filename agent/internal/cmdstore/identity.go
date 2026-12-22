package cmdstore

import "slices"

// Identity says which deliveries the store can answer for: those made to a
// session in its lineage, and only as long as the server knows it by this store
// id.
type Identity struct {
	StoreID string
	// SessionID is this process's use of the store. It changes only when the
	// store rotates.
	SessionID string
	// Lineage holds the sessions whose accepted commands are all recorded
	// here, oldest first, ending with SessionID.
	Lineage []string
}

// publish makes the identity in s the one that readers see. It is called only
// once that identity is on disk.
func (s *Store) publish() {
	id := Identity{StoreID: s.storeID, SessionID: s.sessionID, Lineage: make([]string, len(s.lineage))}
	for i, session := range s.lineage {
		id.Lineage[i] = session.ID
	}
	s.identity.Store(&id)
}

// Identity returns the store's current identity, all of one moment. It takes no
// lock, so it returns at once even while a write hangs on the disk.
func (s *Store) Identity() Identity {
	id := *s.identity.Load()
	id.Lineage = slices.Clone(id.Lineage)
	return id
}

// Degraded reports whether the last completed write failed. Accept keeps
// trying, so it clears by itself when the disk recovers. Like Identity, it
// returns at once.
func (s *Store) Degraded() bool { return s.degraded.Load() }
