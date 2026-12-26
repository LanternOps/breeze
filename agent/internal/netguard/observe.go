package netguard

import (
	"context"
	"time"
)

// Observer sees what the sessions begun with it do. Only the live test sets one.
// Its functions are called from many goroutines, and must return at once.
type Observer struct {
	// Report: the system reported change n at this time.
	Report func(n uint64, at time.Time)
	// Proof: the gateway was asked at this time; ok: it answered. nil: not told.
	Proof func(at time.Time, ok bool)
	// Hold: no sender could go on between from and to, because of a report or
	// else because the last proof was too old. ok: the gateway answered again.
	Hold func(from, to time.Time, reported, ok bool)
	// Send: a write of this kind begins. late: a report has come in since the
	// last good proof began, so it should have been held.
	Send func(kind string, at time.Time, late bool)
}

type observerKey struct{}

// WithObserver makes Begin tell o about its session.
func WithObserver(ctx context.Context, o *Observer) context.Context {
	return context.WithValue(ctx, observerKey{}, o)
}

func observerOf(ctx context.Context) *Observer {
	o, _ := ctx.Value(observerKey{}).(*Observer)
	return o
}

// sending tells the observer, with a look of its own at the count of reports.
func (s *Session) sending(kind string) {
	at := time.Now()
	p := s.proof.last.Load()
	s.observer.Send(kind, at, p == nil || p.reports != s.hub.reports.Count())
}
