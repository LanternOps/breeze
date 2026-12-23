package netguard

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync"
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
	watchChanges       = networkcontext.WatchChanges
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
}

func newHub() *hub { return &hub{sessions: map[*Session]struct{}{}} }

// subscribe registers a new session, with the watcher running.
func (h *hub) subscribe(ctx context.Context) (*Session, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.watching {
		if h.starts > 0 && time.Since(h.endedAt) < watchRestartDelay || maxWatchStarts > 0 && h.starts >= maxWatchStarts {
			return nil, fmt.Errorf("%w: %w", ErrWatchUnavailable, h.endedBy)
		}
		h.watching = true
		h.starts++
		go h.watch()
	}
	s := &Session{hub: h}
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
func (h *hub) cancelAll() {
	for s := range h.sessions {
		s.cancel(ErrNetworkChanged)
		delete(h.sessions, s)
	}
}

func (h *hub) watch() {
	err := errors.New("the watcher stopped unexpectedly") // stays if it panics
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.watching, h.endedAt, h.endedBy = false, time.Now(), err
		h.cancelAll()
	}()
	defer observability.Recoverer("netguard.watch")
	if e := watchChanges(context.Background(), h.notify); e != nil {
		err = e
	}
}

// notify runs on the watcher. A report does not say what changed, so it only
// asks for a recheck.
func (h *hub) notify() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.sessions) == 0 {
		return
	}
	h.dirty = true
	if !h.checking {
		h.checking = true
		go h.recheck()
	}
}

// recheck compares every session with a fresh read, until nothing was reported
// since the last one.
func (h *hub) recheck() {
	finished := false
	defer func() {
		if finished {
			return
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.checking = false
		h.cancelAll()
	}()
	defer observability.Recoverer("netguard.recheck")
	for first := true; ; first = false {
		if !first {
			time.Sleep(recheckSpacing)
		}
		h.mu.Lock()
		h.dirty = false // before the read: a later report asks for another one
		h.mu.Unlock()
		attachments := readAttachments()
		h.mu.Lock()
		for s := range h.sessions {
			if s.snapshot != nil && !s.snapshot.holds(attachments) {
				s.cancel(ErrNetworkChanged)
				delete(h.sessions, s)
			}
		}
		if !h.dirty || len(h.sessions) == 0 {
			h.checking, h.dirty, finished = false, false, true
			h.mu.Unlock()
			return
		}
		h.mu.Unlock()
	}
}

// readAttachments returns no rows when the attachments cannot be read, which no
// snapshot survives. Rows beside an error are what could be read.
func readAttachments() []netattach.Attachment {
	ctx, cancel := context.WithTimeout(context.Background(), recheckTimeout)
	defer cancel()
	attachments, _, _ := currentAttachments(ctx)
	return attachments
}
