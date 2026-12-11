package collectors

import (
	"context"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// eventDetector delivers a fixed list of session events, then closes.
type eventDetector struct {
	events []sessionbroker.SessionEvent
}

func (d *eventDetector) ListSessions() ([]sessionbroker.DetectedSession, error) { return nil, nil }

func (d *eventDetector) WatchSessions(ctx context.Context) <-chan sessionbroker.SessionEvent {
	ch := make(chan sessionbroker.SessionEvent, len(d.events))
	for _, e := range d.events {
		ch <- e
	}
	close(ch)
	return ch
}

func TestSessionCollectorTellsTheObserverOfEachSessionEvent(t *testing.T) {
	events := []sessionbroker.SessionEvent{
		{Type: sessionbroker.SessionLogin, Username: "alice", Session: "2"},
		{Type: sessionbroker.SessionLogout, Username: "alice", Session: "2"},
		{Type: sessionbroker.SessionLogin, Session: "c1"}, // no user name: still a change
	}
	c := &SessionCollector{detector: &eventDetector{events: events}, sessions: map[string]UserSession{}}
	got := make(chan sessionbroker.SessionEvent, len(events))
	c.SetEventObserver(func(e sessionbroker.SessionEvent) { got <- e })

	stop := make(chan struct{})
	defer close(stop)
	c.Start(stop)

	for i, want := range events {
		select {
		case e := <-got:
			if e.Type != want.Type || e.Session != want.Session {
				t.Fatalf("event %d = %+v, want %+v", i, e, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("observer saw %d of %d events", i, len(events))
		}
	}
}
