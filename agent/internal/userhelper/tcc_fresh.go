package userhelper

import (
	"errors"
	"slices"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// A fresh reading before the helper speaks (#15070).
//
// macOS answers a process's Screen Recording and Accessibility checks from a
// cache, so a helper keeps reading "denied" after the person grants them.
// With a readable TCC database the diagnosis finds that out
// (tcc_restart.go). Without Full Disk Access it cannot, and the helper would
// ask for, or name, a permission that is already granted.
//
// So while a denial's row cannot be read, three actions are taken only from a
// process young enough for its readings to be current: repeating the
// Accessibility request, showing the helper's one permission dialog, and
// (when the agent shows the notice) reporting the two permissions at the
// moment the agent starts to name them. An older process restarts itself
// first; the new one reads the real state and acts only on what is missing.
//
// What keeps this from looping:
//
//   - A restart needs a due action and a process older than
//     tccFreshReadingLimit. A process that has just started never restarts.
//   - Each restart is recorded before the exit, per action, in the per-user
//     state dir. The dialog and the notice get one restart per user, ever.
//     Accessibility restarts are held to the limits of the requests
//     themselves (accessibilityRequestDue), counted on their own, so a new
//     process that dies before asking does not earn another.
//   - A restart that cannot be recorded does not happen.
//
// The record is a file of its own: these restarts do not count against the
// stale-denial restart's budget, are not remembered as a grant state, and do
// not put the next process in quiet mode, which may well have to ask.
const (
	// tccFreshReadingLimit is one fast check plus slack: a new process whose
	// Accessibility request waits for its second check is still fresh there.
	tccFreshReadingLimit = tccFastCheckInterval + time.Minute
	// tccFreshRestartResume is how long after such a restart a starting loop
	// is taken to be the one it was made for.
	tccFreshRestartResume = 10 * time.Minute
	// tccFreshRestartRecordName is the record's file, beside
	// tccSelfRestartRecordName and like it without a fallback location.
	tccFreshRestartRecordName = "tcc-fresh-restart"
)

// The actions a restart is recorded for (tccRestartRecord.Fingerprint).
const (
	freshActionAccessibility = "accessibility"
	freshActionDialog        = "dialog"
	freshActionNotice        = "notice"
)

// helperStartedAt is this process's start, on the wall clock: a loop starts
// at every reconnect, but what macOS cached is as old as the process, and a
// Mac's sleep counts.
var helperStartedAt = time.Now().Round(0)

// permissionDialogOpen is set while the helper's permission dialog is up,
// which can be from an earlier connection's loop.
var permissionDialogOpen atomic.Bool

type freshOutcome int

const (
	freshAct        freshOutcome = iota // the readings are current, or this helper never restarts itself
	freshRestarting                     // the process is about to exit; do nothing more
	freshBusy                           // do not act now; retry soon
	freshHeld                           // do not act: no restart is allowed or possible
)

// tccFreshGate decides whether an action may run in this process. A nil gate
// (a helper nothing relaunches) lets everything run.
type tccFreshGate struct {
	now       func() time.Time
	startedAt time.Time
	store     tccRestartStore
	guard     selfRestartGuard // nil: nothing to wait for
	restart   func()

	requested bool
	busy      bool              // an action was held as busy at this check
	lastHold  map[string]string // the reason last logged, per action
}

// useFreshGate gives the loop its gate, and reads whether this process was
// started by one.
func (l *tccCheckLoop) useFreshGate(store tccRestartStore, guard selfRestartGuard) {
	l.fresh = &tccFreshGate{now: l.now, startedAt: helperStartedAt, store: store, guard: guard, restart: requestHelperSelfRestart}
	h, err := store.Load()
	if err != nil {
		return // before says so when it matters
	}
	for _, rec := range h.Restarts {
		if age := l.startedAt.Sub(rec.At); age >= 0 && age < tccFreshRestartResume {
			l.afterFreshRestart = true
			l.resumeDialog = l.resumeDialog || rec.Fingerprint == freshActionDialog
		}
	}
}

// before is asked when action is due and rests on a denial whose TCC row
// cannot be read (denialUnread).
func (g *tccFreshGate) before(action string) freshOutcome {
	if g == nil {
		return freshAct
	}
	if g.requested {
		return freshRestarting
	}
	now := g.now()
	// A start after now is a clock that was moved back: the age is unknown.
	if age := now.Sub(g.startedAt); age >= 0 && age <= tccFreshReadingLimit {
		return freshAct
	}
	if busy := g.busyNow(); busy != "" {
		return g.hold(freshBusy, action, tccRestartReasonBusy, "busy", busy)
	}

	h, err := g.store.Load()
	if errors.Is(err, errTCCRestartHistoryCorrupt) {
		// Neither trusted nor kept: every action counts as used just now.
		h, err = usedUpFreshRestarts(now), nil
		if saveErr := g.store.Save(h); saveErr != nil {
			err = saveErr
		}
	}
	if err != nil {
		return g.hold(freshHeld, action, tccRestartReasonHistoryUnreadable, "error", err.Error())
	}
	if clamped, changed := clampFutureRestarts(h, now); changed {
		// Stored, so that the wait counts from now and not from whenever
		// the clock catches up.
		h = clamped
		if err := g.store.Save(h); err != nil {
			return g.hold(freshHeld, action, tccRestartReasonRecordUnwritable, "error", err.Error())
		}
	}
	if !freshRestartAllowed(h, action, now) {
		return g.hold(freshHeld, action, tccRestartReasonBudgetSpent)
	}

	// Record first, then stop taking work and look once more, as the
	// stale-denial restart does (tccRestartGate.observe).
	if err := g.store.Save(withFreshRestart(h, action, now)); err != nil {
		return g.hold(freshHeld, action, tccRestartReasonRecordUnwritable, "error", err.Error())
	}
	if busy := g.holdNow(); busy != "" {
		if err := g.store.Save(h); err != nil {
			log.Warn("could not take back the record of a restart for a fresh permission reading; it counts as used",
				"action", action, "error", err.Error())
		}
		return g.hold(freshBusy, action, tccRestartReasonBusy, "busy", busy)
	}

	g.requested = true
	log.Info("restarting the helper to read its macOS permissions afresh: its own readings may be out of date and the TCC database cannot be read",
		"action", action, "processAge", now.Sub(g.startedAt).Round(time.Second).String())
	g.restart()
	return freshRestarting
}

func (g *tccFreshGate) busyNow() string {
	switch {
	case permissionDialogOpen.Load():
		return "permission dialog open"
	case g.guard == nil:
		return ""
	}
	return g.guard.selfRestartBusy()
}

func (g *tccFreshGate) holdNow() string {
	if g.guard == nil {
		return ""
	}
	return g.guard.holdForSelfRestart()
}

// hold logs why action does not run now, once per action and reason. A record that
// cannot be used is a Warn: it needs someone to look.
func (g *tccFreshGate) hold(outcome freshOutcome, action, reason string, extra ...any) freshOutcome {
	g.busy = g.busy || outcome == freshBusy
	if g.lastHold[action] != reason {
		if g.lastHold == nil {
			g.lastHold = map[string]string{}
		}
		g.lastHold[action] = reason
		const msg = "a permission request or message needs a fresh reading; not restarting the helper for it now"
		attrs := append([]any{"action", action, "reason", reason}, extra...)
		if reason == tccRestartReasonHistoryUnreadable || reason == tccRestartReasonRecordUnwritable {
			log.Warn(msg, attrs...)
		} else {
			log.Info(msg, attrs...)
		}
	}
	return outcome
}

// freshRestartTimes are the recorded restarts for action, oldest first.
func freshRestartTimes(h tccRestartHistory, action string) []time.Time {
	var out []time.Time
	for _, r := range h.Restarts {
		if r.Fingerprint == action {
			out = append(out, r.At)
		}
	}
	return out
}

// freshRestartAllowed holds the restarts for an action to the action's own
// limit.
func freshRestartAllowed(h tccRestartHistory, action string, now time.Time) bool {
	done := freshRestartTimes(h, action)
	if action == freshActionAccessibility {
		return accessibilityRequestDue(done, now)
	}
	return len(done) == 0
}

// withFreshRestart is h plus a restart for action, keeping as many of its
// earlier ones as the limit looks at. h is not modified.
func withFreshRestart(h tccRestartHistory, action string, now time.Time) tccRestartHistory {
	drop := len(freshRestartTimes(h, action)) + 1 - accessibilityBurstTries
	var next tccRestartHistory
	for _, r := range h.Restarts {
		if r.Fingerprint == action && drop > 0 {
			drop--
			continue
		}
		next.Restarts = append(next.Restarts, r)
	}
	next.Restarts = append(next.Restarts, tccRestartRecord{At: now.UTC(), Fingerprint: action})
	return next
}

// clampFutureRestarts moves restarts recorded after now (the clock was moved
// back) to now, and reports whether there were any.
func clampFutureRestarts(h tccRestartHistory, now time.Time) (tccRestartHistory, bool) {
	changed := false
	next := tccRestartHistory{Restarts: slices.Clone(h.Restarts)}
	for i := range next.Restarts {
		if next.Restarts[i].At.After(now) {
			next.Restarts[i].At, changed = now.UTC(), true
		}
	}
	return next, changed
}

// usedUpFreshRestarts is the record that replaces a corrupt one.
func usedUpFreshRestarts(now time.Time) tccRestartHistory {
	var h tccRestartHistory
	for _, action := range []string{freshActionDialog, freshActionNotice, freshActionAccessibility, freshActionAccessibility, freshActionAccessibility} {
		h.Restarts = append(h.Restarts, tccRestartRecord{At: now.UTC(), Fingerprint: action})
	}
	return h
}

// denialUnread reports whether one of services reads denied while its TCC row
// could not be read, so that nothing tells a missing grant from a stale
// reading. A service that is granted or unverified (macOS 26, #8390) is not
// in the diagnosis.
func denialUnread(d *tccdiag.Diagnosis, services ...tccdiag.Service) bool {
	return d != nil && slices.ContainsFunc(d.Services, func(s tccdiag.ServiceDiagnosis) bool {
		return !s.Observed && s.Verdict == tccdiag.VerdictUnobservable && slices.Contains(services, s.Service)
	})
}
