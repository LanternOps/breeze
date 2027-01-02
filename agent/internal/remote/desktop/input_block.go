package desktop

// Local-input blocking for admin remote-desktop sessions (issue #966).
//
// When enabled for a session, the agent swallows the LOCAL keyboard and mouse
// input on the target device so the on-site user and the remote operator are
// not fighting for control. The remote operator's injected input (via the
// InputHandler / SendInput path) is unaffected — only physical local input is
// blocked.
//
// Safety is the overriding design constraint here: a user must never stay
// locked out of their own machine. The block is released by
//
//  1. an explicit release: the viewer toggles it off, or the session ends
//     (doCleanup). It counts once the operating system has confirmed it, and is
//     tried again until then.
//  2. the end of the process or of the thread that holds the block: the
//     operating system lifts it, so nothing needs to be recovered from disk.
//  3. the max-duration watchdog, after maxBlockDuration, for a session that
//     never ends properly.
//
// The manager is reference-counted so overlapping sessions (rare, but possible
// with multi-monitor or reconnect races) compose correctly: the block engages
// on the first Engage() and lifts on the last Release().

import (
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// maxBlockDuration bounds how long a local-input block can stay engaged without
// an explicit release. It is a safety net for a wedged-but-alive agent, not the
// normal release path. Chosen generously so it never fires during a legitimate
// long support session, while still guaranteeing eventual recovery.
const maxBlockDuration = 4 * time.Hour

// An unconfirmed release is tried again after releaseRetryFirst, then at
// growing intervals of at most releaseRetryMax, until it is confirmed.
const (
	releaseRetryFirst = time.Second
	releaseRetryMax   = 10 * time.Second
)

var errBlockMaxDuration = errors.New("local input is no longer blocked: the time limit was reached")

// inputBlockBackend is the platform-specific interface for blocking and
// unblocking local physical input. Implementations live in
// input_block_{windows,darwin,other}.go.
type inputBlockBackend interface {
	// Block engages local-input blocking. Must be idempotent enough that a
	// double-Block is not catastrophic, but the manager guarantees it is only
	// called on the 0->1 refcount transition.
	Block() error
	// Unblock lifts local-input blocking. A nil error means that the release is
	// confirmed. Must be safe to call again, and after a failed Block.
	Unblock() error
	// Supported reports whether this platform/build can actually block local
	// input. When false, Engage() is a no-op that reports unsupported so the
	// viewer can surface an accurate status instead of a false "blocked".
	Supported() bool
}

// inputBlockLossReporter is a backend that can lose the block on its own.
type inputBlockLossReporter interface {
	// OnLost sets the function that is told, on its own goroutine.
	OnLost(fn func(error))
	// On reports whether the backend still keeps the block.
	On() bool
}

// inputBlockPauser is a backend that must lift the block for Ctrl+Alt+Del and
// sets it again by itself. resume is called once Ctrl+Alt+Del was sent.
type inputBlockPauser interface {
	PauseForSAS() (resume func(), err error)
}

// inputBlockWatcher is told, on its own goroutine, that the block went on or
// off without its own request. reason is non-nil when nobody requested it.
type inputBlockWatcher interface {
	inputBlockChanged(m *InputBlockManager, reason error)
}

// InputBlockManager provides refcounted, watchdog-guarded local-input blocking.
type InputBlockManager struct {
	mu       sync.Mutex
	refCount int
	holders  map[inputBlockWatcher]struct{} // sessions counted in refCount
	backend  inputBlockBackend

	// engaged is true from a successful Block until a confirmed release.
	engaged bool
	// forced is why the pending release was not requested by a session, or nil.
	forced error

	// watchdogStop ends the max-duration timer. Recreated on each engage.
	watchdogStop chan struct{}
	// retryStop ends the retries of an unconfirmed release; nil without one.
	retryStop chan struct{}

	// watchMu guards watchers alone, so that a session can leave while mu is
	// held by a call into the operating system.
	watchMu  sync.Mutex
	watchers map[inputBlockWatcher]struct{}

	// now and the durations are injectable for tests; zero retry intervals
	// mean the defaults.
	now                  func() time.Time
	maxDuration          time.Duration
	retryFirst, retryMax time.Duration
}

var (
	inputBlockMgrOnce     sync.Once
	inputBlockMgrInstance *InputBlockManager
)

// GetInputBlockManager returns the package-level singleton InputBlockManager.
func GetInputBlockManager() *InputBlockManager {
	inputBlockMgrOnce.Do(func() {
		inputBlockMgrInstance = newInputBlockManager(newInputBlockBackend())
	})
	return inputBlockMgrInstance
}

func newInputBlockManager(backend inputBlockBackend) *InputBlockManager {
	m := &InputBlockManager{backend: backend, now: time.Now, maxDuration: maxBlockDuration}
	if r, ok := backend.(inputBlockLossReporter); ok {
		r.OnLost(m.handleLost)
	}
	return m
}

// Supported reports whether local-input blocking is implemented on this platform.
func (m *InputBlockManager) Supported() bool {
	return m.backend.Supported()
}

// IsEngaged reports whether the block is on: requested, or not yet confirmed
// as released.
func (m *InputBlockManager) IsEngaged() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.engaged
}

// Engage requests local-input blocking. Reference-counted: the first caller
// engages the OS-level block and starts the safety watchdog; subsequent callers
// only bump the counter.
//
// Returns (supported, error). supported is false on platforms where blocking is
// not implemented (the call is then a no-op); the viewer uses this to show an
// accurate status. error is non-nil only when blocking IS supported but the
// OS call failed.
func (m *InputBlockManager) Engage() (supported bool, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.engageLocked(nil)
}

// engageFor is Engage for a session, which is counted at most once.
func (m *InputBlockManager) engageFor(s inputBlockWatcher) (supported bool, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.holders[s]; ok {
		return true, nil
	}
	supported, err = m.engageLocked(s)
	if supported && err == nil {
		if m.holders == nil {
			m.holders = map[inputBlockWatcher]struct{}{}
		}
		m.holders[s] = struct{}{}
	}
	return supported, err
}

func (m *InputBlockManager) holds(s inputBlockWatcher) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.holders[s]
	return ok
}

func (m *InputBlockManager) engageLocked(by inputBlockWatcher) (supported bool, err error) {
	if !m.backend.Supported() {
		return false, nil
	}
	if m.refCount > 0 {
		m.refCount++
		return true, nil // already engaged by an earlier session
	}

	wasEngaged := m.engaged // a release is still being retried
	if err := m.backend.Block(); err != nil {
		if !wasEngaged {
			// The call failed, or its outcome is unknown: make sure it is off.
			if uerr := m.backend.Unblock(); uerr != nil {
				m.engaged = true
				m.startRetryLocked(uerr)
			}
		}
		return true, err
	}
	m.stopRetryLocked()
	m.stopWatchdogLocked()
	m.refCount = 1
	m.engaged = true
	m.forced = nil
	m.watchdogStop = make(chan struct{})
	go rtcguard.Func1("input block watchdog", m.runWatchdog)(m.watchdogStop)
	if !wasEngaged {
		m.notifyWatchers(by, nil)
	}

	slog.Info("Local input blocked on target", "maxDuration", m.maxDuration.String())
	return true, nil
}

// Release lifts local-input blocking. Reference-counted: only the final caller
// actually lifts the OS-level block. Idempotent: extra Release calls (e.g. a
// double doCleanup) are safe no-ops once the block is lifted. While a release
// is not confirmed yet, they try it again at once.
func (m *InputBlockManager) Release() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.releaseLocked(nil, true)
}

// releaseFor is Release for a session. One that holds no reference, any more
// or at all, leaves the count alone.
func (m *InputBlockManager) releaseFor(s inputBlockWatcher) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, held := m.holders[s]
	delete(m.holders, s)
	return m.releaseLocked(s, held)
}

func (m *InputBlockManager) releaseLocked(by inputBlockWatcher, held bool) error {
	if !m.backend.Supported() {
		return nil
	}
	if held && m.refCount > 0 {
		m.refCount--
	}
	if m.refCount > 0 {
		return nil // other sessions still want input blocked
	}
	return m.unblockLocked(by)
}

// unblockLocked performs the actual OS-level unblock. Only a confirmed one ends
// the block; otherwise the watchdog keeps running and the release is retried.
// Caller must hold m.mu.
func (m *InputBlockManager) unblockLocked(by inputBlockWatcher) error {
	if !m.engaged {
		return nil
	}
	if err := m.backend.Unblock(); err != nil {
		m.startRetryLocked(err)
		return err
	}
	m.liftedLocked(by, m.forced)
	return nil
}

// liftedLocked records that the block is confirmed to be off.
func (m *InputBlockManager) liftedLocked(by inputBlockWatcher, reason error) {
	m.stopRetryLocked()
	m.stopWatchdogLocked()
	m.engaged = false
	m.forced = nil
	m.notifyWatchers(by, reason)
	slog.Info("Local input unblocked on target")
}

func (m *InputBlockManager) stopWatchdogLocked() {
	if m.watchdogStop != nil {
		close(m.watchdogStop)
		m.watchdogStop = nil
	}
}

func (m *InputBlockManager) startRetryLocked(err error) {
	if m.retryStop != nil {
		return
	}
	slog.Warn("Release of local input not confirmed, trying again", "error", err.Error())
	m.retryStop = make(chan struct{})
	go rtcguard.Func1("input block release", m.retryRelease)(m.retryStop)
}

func (m *InputBlockManager) stopRetryLocked() {
	if m.retryStop != nil {
		close(m.retryStop)
		m.retryStop = nil
	}
}

// retryRelease repeats an unconfirmed release until it is confirmed or a
// session wants the block again. It logs nothing itself: the start and the
// confirmed release are logged.
func (m *InputBlockManager) retryRelease(stop chan struct{}) {
	delay, maxDelay := m.retryFirst, m.retryMax
	if delay <= 0 {
		delay = releaseRetryFirst
	}
	if maxDelay <= 0 {
		maxDelay = releaseRetryMax
	}
	for {
		select {
		case <-stop:
			return
		case <-time.After(delay):
		}
		m.mu.Lock()
		if m.retryStop != stop { // confirmed or engaged again meanwhile
			m.mu.Unlock()
			return
		}
		err := m.unblockLocked(nil)
		m.mu.Unlock()
		if err == nil {
			return
		}
		delay = min(2*delay, maxDelay)
	}
}

// dropAllLocked ends every session's claim. A later release of one of them
// does not count against sessions that engage from now on.
func (m *InputBlockManager) dropAllLocked() {
	m.refCount = 0
	clear(m.holders)
}

// handleLost is called when the backend has given the block up. It is off.
func (m *InputBlockManager) handleLost(reason error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r, ok := m.backend.(inputBlockLossReporter); !m.engaged || (ok && r.On()) {
		return // released or engaged again meanwhile
	}
	slog.Warn("Local-input block lost", "error", reason.Error())
	m.dropAllLocked()
	m.liftedLocked(nil, reason)
}

// PauseForSAS lifts the block before Ctrl+Alt+Del is sent. After an error it
// must not be sent. resume is never nil without an error; call it once
// Ctrl+Alt+Del was sent.
func (m *InputBlockManager) PauseForSAS() (resume func(), err error) {
	p, ok := m.backend.(inputBlockPauser)
	if !ok {
		return func() {}, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return p.PauseForSAS()
}

// watch tells s about later changes of the block, until unwatch.
func (m *InputBlockManager) watch(s inputBlockWatcher) {
	m.watchMu.Lock()
	defer m.watchMu.Unlock()
	if m.watchers == nil {
		m.watchers = map[inputBlockWatcher]struct{}{}
	}
	m.watchers[s] = struct{}{}
}

func (m *InputBlockManager) unwatch(s inputBlockWatcher) {
	m.watchMu.Lock()
	defer m.watchMu.Unlock()
	delete(m.watchers, s)
}

// notifyWatchers tells every watcher but by, which gets the answer to its own
// request.
func (m *InputBlockManager) notifyWatchers(by inputBlockWatcher, reason error) {
	m.watchMu.Lock()
	defer m.watchMu.Unlock()
	for s := range m.watchers {
		if s != by {
			go rtcguard.Func("input block status", func() { s.inputBlockChanged(m, reason) })()
		}
	}
}

// runWatchdog releases the block after maxDuration as a safety net for a
// wedged-but-alive agent. Exits early when stop is closed (normal release).
func (m *InputBlockManager) runWatchdog(stop chan struct{}) {
	timer := time.NewTimer(m.maxDuration)
	defer timer.Stop()

	select {
	case <-stop:
		return
	case <-timer.C:
		m.mu.Lock()
		defer m.mu.Unlock()
		// Re-check under lock: the normal release path may have raced us and
		// already closed our stop channel just as the timer fired.
		if m.watchdogStop != stop || !m.engaged {
			return
		}
		slog.Warn("Local-input block exceeded max duration, force-releasing for safety",
			"maxDuration", m.maxDuration.String())
		// Force a full release regardless of refcount: the watchdog firing means
		// the controlling logic is wedged and refcount bookkeeping is untrustworthy.
		m.dropAllLocked()
		m.forced = errBlockMaxDuration
		_ = m.unblockLocked(nil)
	}
}
