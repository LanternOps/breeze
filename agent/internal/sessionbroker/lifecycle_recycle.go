package sessionbroker

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// Replacing a SYSTEM helper whose process can no longer capture with DXGI
// (#12624).
//
// The budget lives here, in the service, because the helper's own memory does
// not survive the replacement. It need not survive the service: a service
// restart ends every helper (their Job Object closes), so each starts clean.
const (
	helperRecycleLimit  = 3
	helperRecycleWindow = 6 * time.Hour
)

// terminatedWaitRetry paces the wait for a terminated process when Windows
// cannot say whether it is gone.
const terminatedWaitRetry = time.Second

// replacementRetryDelay is just over the registry's backoff after one failed
// spawn (2s), so the retry does not have to wait for the 30s tick.
const replacementRetryDelay = 2100 * time.Millisecond

var (
	ErrHelperRecycleUnavailable = errors.New("this helper cannot be replaced by the lifecycle manager")
	ErrHelperRecycleStale       = errors.New("the helper that asked to be replaced is no longer connected")
	ErrHelperRecycleInProgress  = errors.New("this helper is already being replaced")
	ErrHelperRecycleBudget      = errors.New("helper replacement limit reached")
	ErrHelperRecycleBusy        = errors.New("a command waits for the helper")
	ErrHelperRecyclePending     = errors.New("the helper was terminated but its process has not exited yet; its replacement starts once it is gone")
	ErrHelperRecycleNotStarted  = errors.New("the helper has ended but its replacement has not started yet")
)

// helperRecycleAllowed reports whether a helper replaced at the given times may
// be replaced again now.
func helperRecycleAllowed(history []time.Time, now time.Time) bool {
	return len(recentRecycles(history, now)) < helperRecycleLimit
}

func recentRecycles(history []time.Time, now time.Time) []time.Time {
	recent := make([]time.Time, 0, len(history))
	for _, at := range history {
		if now.Sub(at) < helperRecycleWindow {
			recent = append(recent, at)
		}
	}
	return recent
}

// helperRecycle is one termination of a helper that is to be replaced.
type helperRecycle struct {
	reason string
	used   int
	since  time.Time

	// Whoever sees the process gone first, RecycleHelper or the watcher of its
	// exit, starts the replacement; the other gets the same outcome.
	once sync.Once
	err  error
}

// RecycleHelper replaces the process behind session with a clean helper for
// the same Windows session, immediately rather than on the next reconcile
// tick: a desktop start only waits 10s for a helper to appear.
//
// prepare asks the helper to stop taking work; it returns an error when the
// helper is busy, and then nothing is changed. It runs with no lock held. The
// replacement acts on this exact session: if another helper owns the key by
// then, ErrHelperRecycleStale is returned and that helper is untouched.
//
// A process that was terminated but still exists gets ErrHelperRecyclePending:
// no second helper starts beside it, because the two would compete for the
// screen. Its replacement starts by itself as soon as it is gone.
func (m *HelperLifecycleManager) RecycleHelper(session *Session, reason string, prepare func() error) error {
	key, ok := helperKeyFromSession(session)
	if !ok || key.Role != ipc.HelperRoleSystem || m.broker == nil || m.spawner == nil {
		return ErrHelperRecycleUnavailable
	}
	if err := m.beginRecycle(key, session, reason); err != nil {
		return err
	}
	defer m.endRecycle(key)

	if err := prepare(); err != nil {
		return err
	}
	// From here on work for this helper is refused, not lost with it.
	if !session.BeginReplacement() {
		return ErrHelperRecycleBusy
	}
	entry, untrack, err := m.trackForRecycle(key, session)
	if err != nil {
		session.CancelReplacement()
		return err
	}
	owned, killed, killErr := m.broker.terminateHelperKeyOwner(key, session)
	if !owned {
		if untrack != nil {
			untrack()
		}
		session.CancelReplacement()
		return ErrHelperRecycleStale
	}
	if untrack != nil {
		go m.watchProcess(entry)
	}
	// Spent once a kill was attempted, whatever its outcome: a helper that
	// cannot be killed must not be tried again and again.
	recycle := &helperRecycle{reason: reason, used: m.noteRecycle(key), since: time.Now()}
	gone, err := m.endRecycledProcess(entry, recycle, killed, killErr)
	switch {
	case err != nil:
		log.Warn("lifecycle: helper that can no longer use DXGI capture could not be replaced",
			"helperKey", key.String(), "pid", session.PID, "reason", reason, "error", err.Error())
		return err
	case !gone:
		log.Warn("lifecycle: helper that can no longer use DXGI capture was terminated but its process has not exited yet; its replacement starts once it is gone",
			"helperKey", key.String(), "pid", session.PID, "reason", reason,
			"recyclesInWindow", recycle.used, "limit", helperRecycleLimit, "window", helperRecycleWindow.String())
		return ErrHelperRecyclePending
	}
	return m.startReplacement(entry)
}

// trackForRecycle returns the registry entry of session's process. The entry
// is bound before the kill: after the session closes, the registry may already
// track a successor. A helper this manager did not spawn (a scheduled task) is
// adopted, because without a handle of our own nobody could tell when it is
// gone; then untrack is not nil and undoes that, for a kill that was not
// attempted.
func (m *HelperLifecycleManager) trackForRecycle(key HelperKey, session *Session) (entry *trackedHelper, untrack func(), err error) {
	pid := uint32(session.PID)
	if entry := m.registry.claimForRecycle(key, pid); entry != nil {
		return entry, nil, nil
	}
	process, err := m.openHelper(pid)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %w", ErrHelperRecycleUnavailable, err)
	}
	adopted, previous, ok := m.registry.adopt(key, process, session)
	if !ok {
		_ = process.Close()
		return nil, nil, fmt.Errorf("%w: another process holds its place", ErrHelperRecycleUnavailable)
	}
	return adopted, func() {
		m.registry.release(adopted, previous)
		_ = process.Close()
	}, nil
}

// beginRecycle takes the single-flight slot for key, or says why the helper
// must not be replaced. An exhausted budget is logged once per window.
func (m *HelperLifecycleManager) beginRecycle(key HelperKey, session *Session, reason string) error {
	if m.broker.HelperSessionByKey(key) != session {
		return ErrHelperRecycleStale
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopping {
		return ErrHelperRecycleUnavailable
	}
	if m.recycling[key] {
		return ErrHelperRecycleInProgress
	}
	now := m.now()
	if !helperRecycleAllowed(m.recycles[key], now) {
		if last, logged := m.recycleRefusalLogged[key]; !logged || now.Sub(last) >= helperRecycleWindow {
			if m.recycleRefusalLogged == nil {
				m.recycleRefusalLogged = make(map[HelperKey]time.Time)
			}
			m.recycleRefusalLogged[key] = now
			log.Warn("lifecycle: helper can no longer use DXGI capture but was already replaced too often; its sessions stay on GDI",
				"helperKey", key.String(), "reason", reason,
				"limit", helperRecycleLimit, "window", helperRecycleWindow.String())
		}
		return fmt.Errorf("%w: %d in %s", ErrHelperRecycleBudget, helperRecycleLimit, helperRecycleWindow)
	}
	if m.recycling == nil {
		m.recycling = make(map[HelperKey]bool)
	}
	m.recycling[key] = true
	return nil
}

func (m *HelperLifecycleManager) endRecycle(key HelperKey) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.recycling, key)
}

// noteRecycle consumes one unit of key's budget and returns how many are used.
func (m *HelperLifecycleManager) noteRecycle(key HelperKey) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if m.recycles == nil {
		m.recycles = make(map[HelperKey][]time.Time)
	}
	m.recycles[key] = append(recentRecycles(m.recycles[key], now), now)
	return len(m.recycles[key])
}

// endRecycledProcess waits for the terminated process to go, and terminates it
// through the tracked handle if the broker's kill did not take. gone reports
// that it is; err that it could not be terminated. Neither means that it was
// terminated and still exists: from then on its watcher starts the replacement.
func (m *HelperLifecycleManager) endRecycledProcess(entry *trackedHelper, recycle *helperRecycle, killed bool, killErr error) (gone bool, err error) {
	if killed {
		m.registry.markTerminated(entry, recycle)
	}
	if !waitDone(entry.done, m.gracePeriod) {
		switch err := entry.process.Terminate(); {
		case err == nil:
			killed = true
		case !killed:
			killErr = errors.Join(killErr, err)
		default:
			// Windows refuses to terminate a process that is already ending.
		}
		if killed {
			m.registry.markTerminated(entry, recycle)
		}
		if !waitDone(entry.done, m.finalWait) {
			if killed {
				return false, nil
			}
			return false, killErr
		}
	}
	m.registry.markTerminated(entry, recycle)
	return true, nil
}

// startReplacement starts the helper that takes the place of entry's process,
// which is gone. Success is logged only here, and only for a helper that was
// really started.
func (m *HelperLifecycleManager) startReplacement(entry *trackedHelper) error {
	recycle := entry.recycle
	recycle.once.Do(func() {
		key, oldPID := entry.key, processID(entry.process)
		m.broker.releaseHelperKeyRetention(key, oldPID)
		attrs := []any{"helperKey", key.String(), "oldPid", oldPID, "reason", recycle.reason,
			"after", time.Since(recycle.since).Round(time.Millisecond).String()}
		if pid := m.spawnKey(key); pid != 0 {
			log.Warn("lifecycle: replaced helper that can no longer use DXGI capture", append(attrs, "pid", pid,
				"recyclesInWindow", recycle.used, "limit", helperRecycleLimit, "window", helperRecycleWindow.String())...)
			return
		}
		if !m.wanted(key) || m.broker.HasHelperKeyOwner(key) {
			log.Info("lifecycle: helper that can no longer use DXGI capture has ended; no new one is needed", attrs...)
			return
		}
		if m.registry.successorStarting(entry) {
			log.Info("lifecycle: helper that can no longer use DXGI capture has ended; the run loop is already starting a new one", attrs...)
			return
		}
		recycle.err = ErrHelperRecycleNotStarted
		log.Warn("lifecycle: helper that can no longer use DXGI capture has ended, but a new one could not be started yet; the run loop tries again", attrs...)
		// After the backoff that a failed first spawn has just set.
		time.AfterFunc(replacementRetryDelay, m.kickReconcile)
	})
	return recycle.err
}

// wanted reports whether key should have a helper now.
func (m *HelperLifecycleManager) wanted(key HelperKey) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return !m.stopping && m.desired[key]
}
