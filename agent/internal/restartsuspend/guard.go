// Package restartsuspend suspends BitLocker on the system volume immediately
// before a restart Breeze sends, when the server asked for it (#12321), and
// switches protection back on afterwards.
//
// It is a leaf package: it reaches BitLocker, the disk, the clock and the
// firmware guard only through Deps, wired at agent start. That keeps it
// importable from remote/tools and patching, which cannot import security or
// oemupdates.
//
// The rules (spec: docs/superpowers/specs/devices/2026-12-04-bitlocker-suspend-before-restart-spec.md):
//   - act only on a protected volume with a PIN or startup-key protector;
//   - never join: a volume already suspended by anyone is left alone;
//   - a failed read or a failed suspend on a protected volume refuses the restart;
//   - resume only a suspension this agent made and can still prove is its own.
package restartsuspend

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
)

var log = logging.L("restartsuspend")

const (
	// RebootCount is how many restarts one suspension covers.
	RebootCount = 2

	defaultStepTimeout = 90 * time.Second
	// UnknownGrace matches the firmware guard: a call that was given up on can
	// still land on the volume within this time.
	UnknownGrace    = 10 * time.Minute
	SettleAfterBoot = 10 * time.Minute
	OverdueGrace    = 15 * time.Minute
	ChainLimit      = 24 * time.Hour
)

// Outcomes (wire contract with the server).
const (
	OutcomeSuspended           = "suspended"
	OutcomeNotProtected        = "not_protected"
	OutcomeNotNeeded           = "not_needed"
	OutcomeUnavailable         = "unavailable"
	OutcomeAlreadySuspended    = "already_suspended"
	OutcomeFailed              = "failed"
	OutcomeResumedAfterRestart = "resumed_after_restart"
	OutcomeResumedByWindows    = "resumed_by_windows"
	OutcomeResumedNoRestart    = "resumed_no_restart"
	OutcomeResumedDeadline     = "resumed_deadline"
	OutcomeReleased            = "released"
	OutcomeResumeFailed        = "resume_failed"
)

// Status is one reading of the system volume.
type Status struct {
	Installed bool // false: the BitLocker WMI provider is absent
	Protected bool // protection on
	Suspended bool // encrypted with protectors disabled
	Remaining int  // restarts left on a suspension; valid when Suspended
	NeedsPIN  bool // a PIN or startup-key protector exists
}

// Volume is BitLocker on the system volume. Status returns an error only when
// it could not read; "not installed" is Status{Installed: false}.
type Volume interface {
	Status(ctx context.Context) (Status, error)
	Suspend(ctx context.Context, count int) error
	Resume(ctx context.Context) error
}

// Store holds the record and the outbox. ReadFile returns fs.ErrNotExist when
// a file is absent; WriteFile replaces a file atomically.
type Store interface {
	ReadFile(name string) ([]byte, error)
	WriteFile(name string, data []byte) error
	Remove(name string) error
}

// Deps is everything the guard needs from the system.
type Deps struct {
	Volume        Volume
	Store         Store
	Now           func() time.Time
	BootSeq       func() (uint64, bool) // Windows BootId; false when unavailable
	RebootPending func() (bool, error)
	GuardHeld     func() (bool, error) // the firmware guard holds a record
	InSafeMode    func() bool
	NewID         func() string
	// Uninstalling is true while the agent is being uninstalled: no new
	// suspension may start, since no agent would be left to resume it. Nil
	// means never.
	Uninstalling func() bool
}

// Guard serializes suspend, the OS restart call and rollback.
type Guard struct {
	deps        Deps
	sem         chan struct{}
	outboxMu    sync.Mutex
	unflushed   []Event // events not yet on disk; guarded by outboxMu
	stepTimeout time.Duration

	checkMu       sync.Mutex
	lastResumeErr string
}

// ErrNotWired is returned by a guard the agent never wired.
var ErrNotWired = errors.New("BitLocker suspend is not available in this agent")

// New returns a guard over deps.
func New(d Deps) *Guard {
	return &Guard{deps: d, sem: make(chan struct{}, 1), stepTimeout: defaultStepTimeout}
}

var (
	defaultMu    sync.Mutex
	defaultGuard = New(Deps{})
)

// Default returns the process-wide guard. It is never nil; an unwired guard
// refuses every restart that asks for a suspension.
func Default() *Guard {
	defaultMu.Lock()
	defer defaultMu.Unlock()
	return defaultGuard
}

// SetDefault installs the process-wide guard (agent start, and tests).
func SetDefault(g *Guard) {
	defaultMu.Lock()
	defer defaultMu.Unlock()
	defaultGuard = g
}

// Wired reports whether this agent can suspend BitLocker at all (the guard is
// wired on Windows only). Callers that hold a request for later, like a
// scheduled restart, check it on arrival.
func (g *Guard) Wired() bool { return g.wired() }

func (g *Guard) wired() bool {
	d := g.deps
	return d.Volume != nil && d.Store != nil && d.Now != nil && d.BootSeq != nil &&
		d.RebootPending != nil && d.GuardHeld != nil && d.InSafeMode != nil && d.NewID != nil
}

// Ticket is held from BeforeRestart until the caller reports how the OS
// restart call went. Exactly one of Issued or Failed releases it.
type Ticket struct {
	g     *Guard
	own   bool // this restart made the suspension
	grace time.Duration
	once  sync.Once
}

// Issued reports that the OS accepted the restart.
func (t *Ticket) Issued() {
	if t == nil {
		return
	}
	t.once.Do(func() {
		defer t.g.release()
		if !t.own {
			return
		}
		rec, ok, err := t.g.loadRecord()
		if err != nil || !ok {
			return
		}
		rec.Issued = true
		rec.OverdueAt = t.g.deps.Now().Add(t.grace + OverdueGrace)
		if err := t.g.saveRecord(rec); err != nil {
			log.Warn("restart suspend record write failed", "error", err.Error())
		}
	})
}

// Failed reports that the OS restart call failed, or that the restart may no
// longer run. It rolls back the suspension this restart made, and nothing else.
func (t *Ticket) Failed(ctx context.Context) {
	if t == nil {
		return
	}
	t.once.Do(func() {
		defer t.g.release()
		if !t.own {
			return
		}
		rec, ok, err := t.g.loadRecord()
		if err != nil || !ok {
			return
		}
		t.g.resumeAndVerify(ctx, rec, OutcomeResumedNoRestart, "the restart did not go ahead")
	})
}

func (g *Guard) release() { <-g.sem }

func (g *Guard) acquire(ctx context.Context) bool {
	t := time.NewTimer(g.stepTimeout)
	defer t.Stop()
	select {
	case g.sem <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	case <-t.C:
		return false
	}
}

func (g *Guard) tryAcquire() bool {
	select {
	case g.sem <- struct{}{}:
		return true
	default:
		return false
	}
}

// bounded runs fn with the step limit. A call that does not return in time is
// abandoned (WMI calls cannot be cancelled) and reported as a timeout. A panic
// in fn (go-ole conversions can panic) is returned as an error: the caller
// refuses instead of the agent going down.
func bounded[T any](ctx context.Context, limit time.Duration, fn func(context.Context) (T, error)) (T, error) {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	type result struct {
		v   T
		err error
	}
	ch := make(chan result, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				var zero T
				ch <- result{zero, fmt.Errorf("BitLocker call panicked: %v", p)}
			}
		}()
		v, err := fn(ctx)
		ch <- result{v, err}
	}()
	select {
	case r := <-ch:
		return r.v, r.err
	case <-ctx.Done():
		var zero T
		return zero, fmt.Errorf("BitLocker call timed out: %w", ctx.Err())
	}
}

func (g *Guard) status(ctx context.Context) (Status, error) {
	return bounded(ctx, g.stepTimeout, g.deps.Volume.Status)
}

func (g *Guard) suspend(ctx context.Context) error {
	_, err := bounded(ctx, g.stepTimeout, func(c context.Context) (struct{}, error) {
		return struct{}{}, g.deps.Volume.Suspend(c, RebootCount)
	})
	return err
}

func (g *Guard) resume(ctx context.Context) error {
	_, err := bounded(ctx, g.stepTimeout, func(c context.Context) (struct{}, error) {
		return struct{}{}, g.deps.Volume.Resume(c)
	})
	return err
}

func (g *Guard) refuse(owner, source, op string, err error) (*Ticket, Event, error) {
	ev := g.emit(Event{Operation: op, Outcome: OutcomeFailed, Source: source, Owner: owner, Error: err.Error()})
	return nil, ev, fmt.Errorf("BitLocker could not be suspended: %w", err)
}

// BeforeRestart runs immediately before the OS restart call. A non-nil error
// means the restart must not go ahead; otherwise the caller must finish the
// ticket. grace is the OS countdown the caller is about to start.
func (g *Guard) BeforeRestart(ctx context.Context, owner, source string, grace time.Duration) (*Ticket, Event, error) {
	if !g.wired() {
		return nil, Event{Outcome: OutcomeFailed, Source: source, Owner: owner, Error: ErrNotWired.Error()}, ErrNotWired
	}
	if !g.acquire(ctx) {
		return g.refuse(owner, source, "", errors.New("another restart is still being prepared"))
	}
	// Checked under the lock, so an uninstall's switch-back that holds it is
	// finished before this restart is looked at.
	if g.deps.Uninstalling != nil && g.deps.Uninstalling() {
		g.release()
		return g.refuse(owner, source, "", errors.New("the agent is being uninstalled"))
	}
	ticket, ev, err := g.beforeRestartLocked(ctx, owner, source, grace)
	if err != nil {
		g.release()
		return nil, ev, err
	}
	return ticket, ev, nil
}

func (g *Guard) beforeRestartLocked(ctx context.Context, owner, source string, grace time.Duration) (*Ticket, Event, error) {
	goAhead := func(outcome, note string) (*Ticket, Event, error) {
		ev := g.emit(Event{Outcome: outcome, Source: source, Owner: owner, Error: note})
		return &Ticket{g: g, grace: grace}, ev, nil
	}

	held, err := g.deps.GuardHeld()
	if err != nil {
		return g.refuse(owner, source, "", fmt.Errorf("the firmware update record cannot be read: %w", err))
	}
	if held {
		return goAhead(OutcomeAlreadySuspended, "a firmware update is managing BitLocker")
	}

	st, err := g.status(ctx)
	if err != nil {
		return g.refuse(owner, source, "", err)
	}
	switch {
	case !st.Installed:
		return goAhead(OutcomeUnavailable, "")
	case st.Suspended:
		return goAhead(OutcomeAlreadySuspended, "")
	case !st.Protected:
		return goAhead(OutcomeNotProtected, "")
	case !st.NeedsPIN:
		return goAhead(OutcomeNotNeeded, "")
	}

	now := g.deps.Now()
	boot, bootOK := g.deps.BootSeq()
	rec := record{
		Operation:   g.deps.NewID(),
		Owner:       owner,
		Source:      source,
		State:       statePending,
		SuspendedAt: now,
		BootSeq:     boot,
		BootSeqOK:   bootOK,
		OverdueAt:   now.Add(grace + OverdueGrace),
		LastSeen:    observation{At: now, BootSeq: boot, BootSeqOK: bootOK, Remaining: RebootCount},
	}
	if err := g.saveRecord(rec); err != nil {
		return g.refuse(owner, source, rec.Operation, fmt.Errorf("record the suspension: %w", err))
	}

	if err := g.suspend(ctx); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return g.markUnknownAndRefuse(rec, err)
		}
		after, readErr := g.status(ctx)
		switch {
		case readErr != nil:
			return g.markUnknownAndRefuse(rec, err)
		case !after.Suspended:
			_ = g.removeRecord()
			return g.refuse(owner, source, rec.Operation, err)
		case after.Remaining == RebootCount:
			// The change landed despite the error: it is ours, roll it back.
			g.resumeAndVerify(ctx, rec, OutcomeResumedNoRestart, "the suspend reported an error")
			return g.refuse(owner, source, rec.Operation, err)
		default:
			return g.markUnknownAndRefuse(rec, err)
		}
	}

	after, err := g.status(ctx)
	if err != nil {
		return g.markUnknownAndRefuse(rec, fmt.Errorf("verify the suspension: %w", err))
	}
	if !after.Suspended {
		_ = g.removeRecord()
		return g.refuse(owner, source, rec.Operation, errors.New("the volume did not read as suspended"))
	}
	if after.Remaining != RebootCount {
		return g.markUnknownAndRefuse(rec, fmt.Errorf("the volume reads %d restarts left, expected %d", after.Remaining, RebootCount))
	}
	rec.State = stateSuspended
	if err := g.saveRecord(rec); err != nil {
		log.Warn("restart suspend record write failed", "error", err.Error())
	}
	log.Info("BitLocker suspended for a restart",
		"operation", rec.Operation, "owner", owner, "source", source, "restartsLeft", after.Remaining)
	ev := g.emit(Event{Operation: rec.Operation, Outcome: OutcomeSuspended, Source: source, Owner: owner})
	return &Ticket{g: g, own: true, grace: grace}, ev, nil
}

func (g *Guard) markUnknownAndRefuse(rec record, cause error) (*Ticket, Event, error) {
	rec.State = stateUnknown
	if err := g.saveRecord(rec); err != nil {
		log.Warn("restart suspend record write failed", "error", err.Error())
	}
	return g.refuse(rec.Owner, rec.Source, rec.Operation, cause)
}

// resumeAndVerify switches protection back on and closes the record only when
// a read confirms it. A failure keeps the record and is reported once.
func (g *Guard) resumeAndVerify(ctx context.Context, rec record, outcome, note string) bool {
	err := g.resume(ctx)
	if err == nil {
		var st Status
		st, err = g.status(ctx)
		if err == nil && st.Suspended {
			err = errors.New("protection still reads as suspended after resuming")
		}
	}
	if err != nil {
		g.checkMu.Lock()
		repeat := g.lastResumeErr == err.Error()
		g.lastResumeErr = err.Error()
		g.checkMu.Unlock()
		if !repeat {
			g.emit(Event{Operation: rec.Operation, Outcome: OutcomeResumeFailed, Source: rec.Source, Owner: rec.Owner, Error: err.Error()})
		}
		return false
	}
	g.checkMu.Lock()
	g.lastResumeErr = ""
	g.checkMu.Unlock()
	_ = g.removeRecord()
	log.Info("BitLocker protection switched back on", "operation", rec.Operation, "outcome", outcome)
	g.emit(Event{Operation: rec.Operation, Outcome: outcome, Source: rec.Source, Owner: rec.Owner, Error: note})
	return true
}

func (g *Guard) closeWith(rec record, outcome, note string) {
	_ = g.removeRecord()
	log.Info("BitLocker suspension closed without the agent switching it back", "operation", rec.Operation, "outcome", outcome)
	g.emit(Event{Operation: rec.Operation, Outcome: outcome, Source: rec.Source, Owner: rec.Owner, Error: note})
}

// Check reconciles the record with the volume and switches protection back on
// when its time has come. It runs at agent start and on a timer; it skips a
// round while a restart is being prepared.
func (g *Guard) Check(ctx context.Context) {
	if !g.wired() || !g.tryAcquire() {
		return
	}
	defer g.release()
	g.checkLocked(ctx)
}

func (g *Guard) checkLocked(ctx context.Context) {
	rec, ok, err := g.loadRecord()
	if err != nil {
		log.Warn("restart suspend record unreadable", "error", err.Error())
		return
	}
	if !ok {
		return
	}
	held, err := g.deps.GuardHeld()
	if err != nil {
		return // keep the record; retry
	}
	if held {
		g.closeWith(rec, OutcomeReleased, "a firmware update is managing BitLocker")
		return
	}
	now := g.deps.Now()
	st, err := g.status(ctx)
	if err != nil {
		log.Warn("restart suspend check could not read BitLocker", "error", err.Error())
		return // read failures keep the record
	}
	boot, bootOK := g.deps.BootSeq()

	if rec.State == statePending || rec.State == stateUnknown {
		if now.Sub(rec.SuspendedAt) < UnknownGrace && !now.Before(rec.SuspendedAt) {
			return
		}
		sameBoot := bootOK && rec.BootSeqOK && boot == rec.BootSeq
		switch {
		case !st.Suspended:
			_ = g.removeRecord() // nothing landed
		case sameBoot && st.Remaining == RebootCount:
			g.resumeAndVerify(ctx, rec, OutcomeResumedNoRestart, "the restart was refused")
		default:
			g.closeWith(rec, OutcomeReleased, "the suspension could not be confirmed as this agent's")
		}
		return
	}

	// A confirmed suspension: is it still provably ours?
	boots, bootsKnown := uint64(0), false
	if bootOK && rec.BootSeqOK {
		if boot < rec.BootSeq {
			g.closeWith(rec, OutcomeReleased, "the boot number went backwards")
			return
		}
		boots, bootsKnown = boot-rec.BootSeq, true
	}
	if !st.Suspended {
		if bootsKnown && boots >= RebootCount {
			g.closeWith(rec, OutcomeResumedByWindows, "")
		} else {
			g.closeWith(rec, OutcomeReleased, "protection was switched back on by something else")
		}
		return
	}
	if !countStillOurs(st.Remaining, rec.LastSeen.Remaining, boots, bootsKnown) {
		g.closeWith(rec, OutcomeReleased, "the suspension no longer matches this agent's")
		return
	}

	clockBack := now.Before(rec.LastSeen.At)
	if !clockBack {
		if bootsKnown && boots > 0 && (!rec.LastSeen.BootSeqOK || boot != rec.LastSeen.BootSeq) {
			rec.NewBootAt = now
		}
		rec.LastSeen = observation{At: now, BootSeq: boot, BootSeqOK: bootOK, Remaining: st.Remaining}
		if err := g.saveRecord(rec); err != nil {
			log.Warn("restart suspend record write failed", "error", err.Error())
		}
	}

	switch {
	case clockBack:
		g.resumeAndVerify(ctx, rec, OutcomeResumedDeadline, "the system clock moved back")
	case !now.Before(rec.SuspendedAt.Add(ChainLimit)):
		g.resumeAndVerify(ctx, rec, OutcomeResumedDeadline, "")
	case g.deps.InSafeMode():
		// The way back to normal Windows needs the remaining count.
	case bootsKnown && boots == 0:
		if !now.Before(rec.OverdueAt) {
			g.resumeAndVerify(ctx, rec, OutcomeResumedNoRestart, "")
		}
	case bootsKnown && boots > 0:
		if rec.NewBootAt.IsZero() || now.Sub(rec.NewBootAt) < SettleAfterBoot {
			return
		}
		pending, err := g.deps.RebootPending()
		if err != nil || pending {
			return
		}
		g.resumeAndVerify(ctx, rec, OutcomeResumedAfterRestart, "")
	}
}

// countStillOurs reports whether remaining is a count this agent's suspension
// can show after boots restarts. Windows lowers the count some time after a
// boot, not during it: seconds to about a minute after boot (8 s and 64 s seen
// on lab VMs). The agent service checks within seconds, so after a boot the
// count may still read one higher than the boots imply. It never rises, and on
// the boot of the suspension it never drops.
func countStillOurs(remaining, lastSeen int, boots uint64, bootsKnown bool) bool {
	if remaining < 1 || remaining > lastSeen {
		return false
	}
	if !bootsKnown {
		return true
	}
	if boots == 0 {
		return remaining == RebootCount
	}
	if boots > RebootCount {
		return false
	}
	lowest := RebootCount - int(boots)
	return remaining >= lowest && remaining <= lowest+1
}

// BeforeUninstall switches back on a suspension this agent made, so removing
// the agent never leaves the drive suspended on Breeze's account.
func (g *Guard) BeforeUninstall(ctx context.Context) error {
	if !g.wired() {
		return nil
	}
	if !g.acquire(ctx) {
		return errors.New("a restart is being prepared")
	}
	defer g.release()
	rec, ok, err := g.loadRecord()
	if err != nil || !ok {
		return err
	}
	st, err := g.status(ctx)
	if err != nil {
		return err
	}
	if !st.Suspended {
		_ = g.removeRecord()
		return nil
	}
	boot, bootOK := g.deps.BootSeq()
	boots, bootsKnown := uint64(0), false
	if bootOK && rec.BootSeqOK {
		if boot < rec.BootSeq {
			g.closeWith(rec, OutcomeReleased, "the boot number went backwards")
			return nil
		}
		boots, bootsKnown = boot-rec.BootSeq, true
	}
	if !countStillOurs(st.Remaining, rec.LastSeen.Remaining, boots, bootsKnown) {
		g.closeWith(rec, OutcomeReleased, "the suspension no longer matches this agent's")
		return nil
	}
	if !g.resumeAndVerify(ctx, rec, OutcomeResumedNoRestart, "the agent is being uninstalled") {
		return errors.New("BitLocker protection could not be switched back on")
	}
	return nil
}
