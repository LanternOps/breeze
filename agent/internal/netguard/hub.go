package netguard

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/netattach"
	"github.com/breeze-rmm/agent/internal/observability"
)

// ErrWatchUnavailable: the system's network change reports cannot be read, so
// no session may start.
var ErrWatchUnavailable = errors.New("netguard: network change watcher unavailable")

// The seams of this file; only tests set them.
var (
	currentAttachments = func(ctx context.Context) ([]netattach.Attachment, bool, error) { return netattach.Current(ctx, "") }
	watchChanges       = networkcontext.WatchReports
	// maxWatchStarts limits the watchers this process ever starts; 0 is no limit.
	maxWatchStarts    = watchStartLimit(runtime.GOOS)
	watchRestartDelay = time.Second
	sharedHub         = newHub()
)

const (
	recheckTimeout = 3 * time.Second
	// recheckSpacing keeps a burst of reports to a few reads. A scan can cause
	// one itself: macOS reports neighbour entries as route changes.
	recheckSpacing = 50 * time.Millisecond
)

// watchStartLimit: each start on Windows takes a callback slot that the Go
// runtime never gives back.
func watchStartLimit(goos string) int {
	if goos == "windows" {
		return 3
	}
	return 0
}

// hub runs the one change watcher of the process and tells the sessions. The
// watcher starts with the first session and then stays: starting one per
// session would use up the slots on Windows. One that ended is started again by
// the next Begin, so nothing waits in between.
type hub struct {
	mu       sync.Mutex
	watching bool
	starts   int
	endedAt  time.Time
	endedBy  error
	// sessions are the ones a change can cancel.
	sessions map[*Session]struct{}
	// checking: a recheck is running. dirty: something was reported since it
	// last read.
	checking, dirty bool
	covers          uint64        // the reports that the running recheck knows of
	passed          chan struct{} // closed after each pass of a recheck
	observed        uint64        // the reports the observers were told of
	checkedAt       time.Time     // when the last recheck read
	// reading holds one token while a read of the network's state is under way,
	// so that a read that hangs is never joined by another.
	reading chan struct{}

	// reports is counted by the watcher, before it calls notify. Senders compare
	// it without a lock.
	reports networkcontext.Reports
	// alarm ends what waits, such as a connect, when a report comes in. rung is
	// the count it was last replaced at.
	alarm atomic.Pointer[alarm]
	rung  atomic.Uint64
}

type alarm struct {
	ctx  context.Context
	ring context.CancelFunc
}

func newAlarm() *alarm {
	a := &alarm{}
	a.ctx, a.ring = context.WithCancel(context.Background())
	return a
}

func newHub() *hub {
	h := &hub{sessions: map[*Session]struct{}{}, reading: make(chan struct{}, 1), passed: make(chan struct{})}
	h.alarm.Store(newAlarm())
	return h
}

// ring ends the alarm if something was reported since the last time. It takes no
// lock.
func (h *hub) ring() {
	if n := h.reports.Count(); h.rung.Swap(n) != n {
		h.alarm.Swap(newAlarm()).ring()
	}
}

// subscribe registers a new session, with the watcher running.
func (h *hub) subscribe(ctx context.Context) (*Session, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.watching {
		if maxWatchStarts > 0 && h.starts >= maxWatchStarts {
			return nil, fmt.Errorf("%w: the change watcher ended and may not be started again: %w", ErrWatchUnavailable, h.endedBy)
		}
		if h.starts > 0 && time.Since(h.endedAt) < watchRestartDelay {
			return nil, fmt.Errorf("%w: the change watcher ended: %w", ErrWatchUnavailable, h.endedBy)
		}
		h.watching = true
		h.starts++
		go h.watch()
	}
	s := &Session{hub: h, observer: observerOf(ctx)}
	s.ctx, s.cancel = context.WithCancelCause(ctx)
	h.sessions[s] = struct{}{}
	return s, nil
}

func (h *hub) unsubscribe(s *Session) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.sessions, s)
}

// cancelAll ends every session, because nobody can tell what changes any more.
// The caller holds mu.
func (h *hub) cancelAll(cause error) {
	for s := range h.sessions {
		s.cancel(cause)
		delete(h.sessions, s)
	}
}

func (h *hub) watch() {
	err := errors.New("the watcher stopped unexpectedly") // stays if it panics
	defer func() {
		h.reports.Mark() // what it missed, nobody knows: stop the sending first
		h.ring()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.watching, h.endedAt, h.endedBy = false, time.Now(), err
		h.cancelAll(&blindError{text: "the change watcher ended", cause: err})
		slog.Warn("the network change watcher ended", "error", err, "starts", h.starts, "mayStartAgain", maxWatchStarts == 0 || h.starts < maxWatchStarts)
	}()
	defer observability.Recoverer("netguard.watch")
	if e := watchChanges(context.Background(), &h.reports, h.notify); e != nil {
		err = e
	}
}

// notify runs on the watcher, after the report was counted. A report does not say
// what changed, so it asks for a recheck.
func (h *hub) notify() {
	h.ring()
	h.mu.Lock()
	defer h.mu.Unlock()
	h.observe()
	if len(h.sessions) == 0 {
		return
	}
	h.dirty = true
	if !h.checking {
		h.checking = true
		go h.recheck()
	}
}

// observe tells the observers of new reports. The caller holds mu.
func (h *hub) observe() {
	now := h.reports.Count()
	for s := range h.sessions {
		for n := h.observed + 1; s.observer != nil && n <= now; n++ {
			s.observer.Report(n, h.reports.Time(n))
		}
	}
	h.observed = now
}

// awaitChecked waits until a recheck that knew of every report so far has found s
// unchanged, and returns how many those were. It does not wait for notify to ask
// for one.
func (h *hub) awaitChecked(ctx context.Context, s *Session) (uint64, error) {
	for {
		h.mu.Lock()
		n := h.reports.Count()
		if s.checked >= n {
			h.mu.Unlock()
			return n, nil
		}
		if !h.checking {
			h.checking = true
			go h.recheck()
		} else if h.covers < n {
			h.dirty = true
		}
		passed := h.passed
		h.mu.Unlock()
		select {
		case <-passed:
		case <-ctx.Done():
			return 0, context.Cause(ctx)
		}
	}
}

// recheck compares every session with a fresh read, until nothing was reported
// since the last one.
func (h *hub) recheck() {
	var failure error = &blindError{text: "the check for a network change stopped unexpectedly"} // stays if it panics
	defer func() {
		if failure == nil {
			return
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.checking = false
		h.cancelAll(failure)
	}()
	defer observability.Recoverer("netguard.recheck")
	for {
		h.mu.Lock()
		wait := recheckSpacing - time.Since(h.checkedAt)
		h.mu.Unlock()
		time.Sleep(wait) // also after an earlier recheck: a slow burst starts many
		h.mu.Lock()
		h.checkedAt = time.Now()
		h.dirty = false // before the read: a later report asks for another one
		reports := h.reports.Count()
		h.covers = reports
		// Only these: a session that gets its snapshot later reads for itself.
		snapshots := map[*Session]*snapshot{}
		var links []uint32
		for s := range h.sessions {
			if s.snapshot != nil {
				snapshots[s] = s.snapshot
				links = append(links, s.snapshot.index)
			}
		}
		h.mu.Unlock()
		now, err := h.read(context.Background(), links)
		if err != nil {
			failure = err
			return
		}
		h.mu.Lock()
		for s, snap := range snapshots {
			if cause := snap.changed(now); cause != nil {
				s.cancel(cause)
				delete(h.sessions, s)
			} else {
				s.checked = max(s.checked, reports)
			}
		}
		close(h.passed)
		h.passed = make(chan struct{})
		if !h.dirty || len(h.sessions) == 0 {
			h.checking, h.dirty, failure = false, false, nil
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
	}
}

// observation is one read of the network's state. Rows beside an error are what
// could be read. An interface whose link could not be read has no entry.
type observation struct {
	attachments []netattach.Attachment
	err         error
	links       map[uint32]linkState
}

func (h *hub) read(ctx context.Context, links []uint32) (observation, error) {
	return guardedRead(ctx, h, func(ctx context.Context) observation {
		o := observation{links: map[uint32]linkState{}}
		// The links first: one that is lost after this is reported again.
		for _, index := range links {
			if link, err := readLink(index); err == nil {
				o.links[index] = link
			}
		}
		o.attachments, _, o.err = currentAttachments(ctx)
		return o
	})
}

// guardedRead runs read in a goroutine of its own and waits recheckTimeout for
// it at most: a system call that hangs does not look at a context. One that
// hangs is left behind, and no other is started before it returns.
func guardedRead[T any](ctx context.Context, h *hub, read func(context.Context) T) (T, error) {
	var none T
	limit, cancel := context.WithTimeout(ctx, recheckTimeout)
	defer cancel()
	late := func() error {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return &blindError{text: fmt.Sprintf("the state of the network could not be read within %s", recheckTimeout)}
	}
	select {
	case h.reading <- struct{}{}:
	case <-limit.Done():
		return none, late()
	}
	type result struct {
		value T
		ok    bool
	}
	out := make(chan result, 1)
	go func() {
		var r result // not ok if it panics
		defer func() {
			<-h.reading
			out <- r
		}()
		defer observability.Recoverer("netguard.read")
		r.value = read(limit)
		r.ok = true
	}()
	select {
	case r := <-out:
		if !r.ok {
			return none, &blindError{text: "the read of the network's state stopped unexpectedly"}
		}
		return r.value, nil
	case <-limit.Done():
		return none, late()
	}
}
