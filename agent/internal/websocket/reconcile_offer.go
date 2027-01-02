package websocket

import "sync"

// ReconcileOffer is whether the server offered command reconcile on a
// connection, which its welcome says. The server hands commands to a connection,
// and notes for reconcile that it did, before it writes the welcome: until then
// the question is open.
type ReconcileOffer struct {
	known   chan struct{}
	once    sync.Once
	offered bool
}

func newReconcileOffer() *ReconcileOffer { return &ReconcileOffer{known: make(chan struct{})} }

// KnownReconcileOffer is an offer that is settled.
func KnownReconcileOffer(offered bool) *ReconcileOffer {
	o := newReconcileOffer()
	o.settle(offered)
	return o
}

// settle answers the question. The first answer counts.
func (o *ReconcileOffer) settle(offered bool) {
	o.once.Do(func() {
		o.offered = offered
		close(o.known)
	})
}

// Known closes when the question is settled.
func (o *ReconcileOffer) Known() <-chan struct{} { return o.known }

// Offered reports whether the server offered reconcile, as far as is known.
func (o *ReconcileOffer) Offered() bool {
	select {
	case <-o.known:
		return o.offered
	default:
		return false
	}
}
