package restartsuspend

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"unicode/utf8"
)

// Event is one outcome, kept on disk until the server acknowledges it. The
// heartbeat carries pending events oldest first. Nothing is dropped while
// unacknowledged, except past maxOutboxEvents, where the oldest go.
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

// maxOutboxEvents keeps the outbox file readable: the store will not read a
// file over 1 MiB, and an event is at most about 700 bytes. A server that
// does not acknowledge these events (any server before the API side of
// #12321) would otherwise let the file grow with every restart until it
// could not be read again. Past the cap the oldest events are dropped.
const maxOutboxEvents = 1000

// readOutboxLocked returns the events on disk. A file that cannot be read
// right now is an error — never "empty", which would overwrite or delete
// events the server has not acknowledged. A file that reads but does not parse
// is kept aside under another name and treated as empty, so one bad write
// cannot block every later event.
func (g *Guard) readOutboxLocked() ([]Event, error) {
	b, err := g.deps.Store.ReadFile(outboxFile)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var evs []Event
	if err := json.Unmarshal(b, &evs); err != nil {
		aside := fmt.Sprintf("%s.corrupt-%d", outboxFile, g.deps.Now().UnixMilli())
		if werr := g.deps.Store.WriteFile(aside, b); werr != nil {
			return nil, fmt.Errorf("outbox is corrupt and could not be kept aside: %w", werr)
		}
		log.Warn("restart suspend outbox was corrupt; kept aside", "file", aside, "error", err.Error())
		return nil, nil
	}
	return evs, nil
}

func (g *Guard) writeOutboxLocked(evs []Event) error {
	if len(evs) == 0 {
		err := g.deps.Store.Remove(outboxFile)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if over := len(evs) - maxOutboxEvents; over > 0 {
		log.Warn("restart suspend outbox full; dropping the oldest unacknowledged events", "dropped", over)
		evs = evs[over:]
	}
	b, err := json.Marshal(evs)
	if err != nil {
		return err
	}
	return g.deps.Store.WriteFile(outboxFile, b)
}

// flushLocked merges events held in memory (written while the file could not
// be read or written) onto the file, after the ones already there. It returns
// everything pending, oldest first; on a read error, the file's events are
// unknown and only the held ones are returned.
func (g *Guard) flushLocked() ([]Event, error) {
	evs, err := g.readOutboxLocked()
	if err != nil {
		return append([]Event(nil), g.unflushed...), err
	}
	if len(g.unflushed) == 0 {
		return evs, nil
	}
	merged := append(evs, g.unflushed...)
	if err := g.writeOutboxLocked(merged); err != nil {
		return merged, err
	}
	g.unflushed = nil
	return merged, nil
}

// emit records an event in the outbox before the caller acts on it, and
// returns it. If the file cannot be read or written right now, the event is
// held in memory and written with the next successful access.
func (g *Guard) emit(ev Event) Event {
	if ev.ID == "" {
		ev.ID = g.deps.NewID()
	}
	if ev.AtUnixMs == 0 {
		ev.AtUnixMs = g.deps.Now().UnixMilli()
	}
	ev.Error = truncateUTF8(ev.Error, maxEventError)
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	g.unflushed = append(g.unflushed, ev)
	if _, err := g.flushLocked(); err != nil {
		log.Warn("restart suspend outbox not written yet; holding the event", "outcome", ev.Outcome, "error", err.Error())
	}
	return ev
}

// truncateUTF8 cuts s to at most n bytes without splitting a character.
func truncateUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// PendingEvents returns up to max unacknowledged events, oldest first.
func (g *Guard) PendingEvents(max int) []Event {
	if g == nil || g.deps.Store == nil {
		return nil
	}
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	evs, err := g.flushLocked()
	if err != nil {
		log.Warn("restart suspend outbox unreadable", "error", err.Error())
	}
	if max >= 0 && len(evs) > max {
		evs = evs[:max]
	}
	return evs
}

// Acknowledge deletes the events the server confirmed. Unknown ids are
// ignored. If the file cannot be read, nothing on disk is changed.
func (g *Guard) Acknowledge(ids []string) {
	if g == nil || g.deps.Store == nil || len(ids) == 0 {
		return
	}
	acked := make(map[string]bool, len(ids))
	for _, id := range ids {
		acked[id] = true
	}
	keep := func(evs []Event) []Event {
		kept := evs[:0]
		for _, ev := range evs {
			if !acked[ev.ID] {
				kept = append(kept, ev)
			}
		}
		return kept
	}
	g.outboxMu.Lock()
	defer g.outboxMu.Unlock()
	g.unflushed = keep(g.unflushed)
	evs, err := g.readOutboxLocked()
	if err != nil {
		log.Warn("restart suspend outbox unreadable; acknowledgement applied next time", "error", err.Error())
		return
	}
	if err := g.writeOutboxLocked(keep(evs)); err != nil {
		log.Warn("restart suspend outbox write failed", "error", err.Error())
	}
}
