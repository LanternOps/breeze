package heartbeat

import "sync"

// intakeOrder has commands go to work in the order they arrived, on whatever path
// (#14985). A command can wait up to storeRecordWait for its record while one that
// arrived later need not wait at all: without this, a cancel_reboot would find
// nothing to cancel and the schedule_reboot before it would then schedule the
// restart. The agent cannot tell which commands undo each other, so it keeps the
// order of all.
//
// Everybody waits for the disk at the same time and gives up after a time of
// their own, counted from their arrival. So none is held back for longer than
// storeRecordWait after it arrived, however many are before it, and with a disk
// that works for no longer than the flushes take.
//
// Two commands that arrive over the websocket at the same moment have no order:
// each comes on a goroutine of its own. The zero value is ready.
type intakeOrder struct {
	mu   sync.Mutex
	last <-chan struct{} // closes when all that arrived so far have gone on
}

// turn is one command's place in the order. A nil turn waits for nobody and holds
// nobody back.
type turn struct {
	ahead <-chan struct{} // nil: nobody
	gone  chan struct{}
	once  sync.Once
}

func (o *intakeOrder) enter() *turn {
	o.mu.Lock()
	defer o.mu.Unlock()
	t := &turn{ahead: o.last, gone: make(chan struct{})}
	o.last = t.gone
	return t
}

// await returns when everybody who arrived before has gone on, or when giveUp
// closes.
func (t *turn) await(giveUp <-chan struct{}) {
	if t == nil || t.ahead == nil {
		return
	}
	select {
	case <-t.ahead:
	case <-giveUp:
	}
}

// leave lets the next ones go on, as far as this one is concerned: it is with its
// pool, or will not run. Calling it again does nothing.
func (t *turn) leave() {
	if t == nil {
		return
	}
	t.once.Do(func() {
		if t.ahead == nil {
			close(t.gone)
			return
		}
		select {
		case <-t.ahead:
			close(t.gone)
		default: // it did not wait for its turn; those behind it still do
			go func() {
				<-t.ahead
				close(t.gone)
			}()
		}
	})
}
