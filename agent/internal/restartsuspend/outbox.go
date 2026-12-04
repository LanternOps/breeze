package restartsuspend

import (
	"encoding/json"
	"errors"
	"io/fs"
)

// Event is one outcome, kept on disk until the server acknowledges it. The
// heartbeat carries pending events oldest first; nothing is dropped or evicted
// while unacknowledged.
type Event struct {
	ID        string `json:"id"`
	Operation string `json:"operation,omitempty"`
	Outcome   string `json:"outcome"`
	AtUnixMs  int64  `json:"atUnixMs"`
	Source    string `json:"source,omitempty"`
	Owner     string `json:"owner,omitempty"`
	Error     string `json:"error,omitempty"`
}

// maxEventError bounds the error text an event carries (the server's limit).
const maxEventError = 500

func (g *Guard) readOutboxLocked() []Event {
	b, err := g.deps.Store.ReadFile(outboxFile)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		log.Warn("restart suspend outbox unreadable", "error", err.Error())
		return nil
	}
	var evs []Event
	if err := json.Unmarshal(b, &evs); err != nil {
		log.Warn("restart suspend outbox corrupt", "error", err.Error())
		return nil
	}
	return evs
}

func (g *Guard) writeOutboxLocked(evs []Event) error {
	if len(evs) == 0 {
		err := g.deps.Store.Remove(outboxFile)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	b, err := json.Marshal(evs)
	if err != nil {
		return err
	}
	return g.deps.Store.WriteFile(outboxFile, b)
}

// emit records an event in the outbox before the caller acts on it, and
// returns it.
func (g *Guard) emit(ev Event) Event {
	if ev.ID == "" {
		ev.ID = g.deps.NewID()
	}
	if ev.AtUnixMs == 0 {
		ev.AtUnixMs = g.deps.Now().UnixMilli()
	}
	if len(ev.Error) > maxEventError {
		ev.Error = ev.Error[:maxEventError]
	}
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	evs := append(g.readOutboxLocked(), ev)
	if err := g.writeOutboxLocked(evs); err != nil {
		log.Warn("restart suspend outbox write failed", "outcome", ev.Outcome, "error", err.Error())
	}
	return ev
}

// PendingEvents returns up to max unacknowledged events, oldest first.
func (g *Guard) PendingEvents(max int) []Event {
	if g == nil || g.deps.Store == nil {
		return nil
	}
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	evs := g.readOutboxLocked()
	if max >= 0 && len(evs) > max {
		evs = evs[:max]
	}
	return evs
}

// Acknowledge deletes the events the server confirmed. Unknown ids are ignored.
func (g *Guard) Acknowledge(ids []string) {
	if g == nil || g.deps.Store == nil || len(ids) == 0 {
		return
	}
	acked := make(map[string]bool, len(ids))
	for _, id := range ids {
		acked[id] = true
	}
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	evs := g.readOutboxLocked()
	kept := evs[:0]
	for _, ev := range evs {
		if !acked[ev.ID] {
			kept = append(kept, ev)
		}
	}
	if err := g.writeOutboxLocked(kept); err != nil {
		log.Warn("restart suspend outbox write failed", "error", err.Error())
	}
}
