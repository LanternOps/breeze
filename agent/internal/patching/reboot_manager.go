// RebootManager: scheduling, user notification, circuit breaking and execution
// of a deferred reboot.
//
// Intentionally untagged. Before #3197 the whole manager lived in
// reboot_windows.go behind //go:build windows, with reboot_other.go providing a
// no-op stub for every other platform. Two consequences, both fixed here:
//
//   - Nothing about it was testable. ./internal/patching is not in the
//     test-agent-windows package allowlist, so a windows-tagged test would run
//     nowhere in CI (issues #3019, #3046). Now the manager, its notification
//     timers and its circuit breaker all compile and test on linux.
//   - Linux and macOS silently never rebooted. patchJobExecutor dispatches
//     schedule_reboot with no OS check, the stub's Schedule() returned nil
//     without doing anything, and the patch job recorded a clean result. A
//     "patch reboots now warn the user" fix that is Windows-only would have
//     left that in place.
//
// Only the OS invocation is platform-specific now; see reboot_os_*.go.
package patching

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

const (
	// flashHoldRetryInterval is how often a reboot held for a firmware update
	// asks again. Each section ends by itself within flashguard.MaxTTL.
	flashHoldRetryInterval = time.Minute

	flashHoldResumeTitle = "Restarting Shortly"
	flashHoldResumeBody  = "A firmware update has finished. Your computer will restart shortly. Save your work now."
)

// RebootState tracks the current reboot scheduling state. Serialised to the API
// by the get_reboot_status command handler.
type RebootState struct {
	PendingReboot    bool      `json:"pendingReboot"`
	RebootScheduled  bool      `json:"rebootScheduled"`
	ScheduledAt      time.Time `json:"scheduledAt,omitempty"`
	Deadline         time.Time `json:"deadline,omitempty"`
	Reason           string    `json:"reason,omitempty"`
	NotifiedUser     bool      `json:"notifiedUser"`
	NotificationSent time.Time `json:"notificationSent,omitempty"`
	Source           string    `json:"source"` // "patch_install", "manual", "policy"
	// NotificationsPlanned is how many user warnings the most recently scheduled
	// reboot will emit. Read it together with RebootScheduled, which is what
	// tracks liveness: while RebootScheduled is true this is always >= 1 (#3197
	// — a zero there would mean a silent reboot, which is why this field is
	// surfaced to the console at all). Cancel resets it to 0; a reboot that has
	// already fired deliberately leaves it set, so a status dump can still show
	// that the reboot which took the machine down had been announced.
	NotificationsPlanned int `json:"notificationsPlanned"`
	// LastError records why the most recent reboot attempt did not happen — an
	// OS shutdown invocation that failed, or a circuit-breaker block. Without it
	// RebootScheduled:false is ambiguous between "the machine is going down right
	// now" and "the reboot failed and the machine is still up", which left a
	// failed reboot visible only in agent logs. Cleared by the next Schedule.
	LastError string `json:"lastError,omitempty"`
	// SuspendBitLocker reports that the scheduled restart will suspend
	// BitLocker immediately before it runs (#12321).
	SuspendBitLocker bool `json:"suspendBitLocker,omitempty"`

	// Deferral budget for the current schedule (#3207). Zero-valued when the
	// policy did not enable it, which is the default and reproduces the
	// pre-#3207 behaviour exactly. Not omitempty: the console needs to tell
	// "this restart cannot be postponed" apart from "this agent predates
	// deferral", and an omitted field reads as the latter.
	DeferralAllowed bool `json:"deferralAllowed"`
	DeferralsUsed   int  `json:"deferralsUsed"`
	MaxDeferrals    int  `json:"maxDeferrals"`
	DeferralMinutes int  `json:"deferralMinutes"`

	// LastUserAction is the most recent decision the person at the keyboard
	// made on a restart prompt (#10190 W05): Postpone or Restart now, when,
	// and which renderer carried it. The console audits it once per
	// decision. Kept across schedules; nil until the first decision.
	LastUserAction *RebootUserAction `json:"lastUserAction,omitempty"`

	// DeadlineAction is the schedule's deadline action (#11065 W06); empty is
	// today's force. Held and HeldAt report a hold schedule's restart that was
	// dropped because it could not begin before the window closed
	// (LastError starts with RebootHeldReason). Cleared by the next Schedule.
	DeadlineAction string    `json:"deadlineAction,omitempty"`
	Held           bool      `json:"held,omitempty"`
	HeldAt         time.Time `json:"heldAt,omitempty"`

	// OSCountdownArmed reports that the restart has been handed to the OS and
	// its countdown is still running (#12796): RebootScheduled is false from
	// that moment, but the machine has not gone down yet. The heartbeat keeps
	// reporting the restart, and the person's last decision with it, while
	// this is true. Not on the wire: the heartbeat's RebootStatusReport is the
	// contract, and the reboot-status command result stays as it was.
	OSCountdownArmed bool `json:"-"`

	// WaitingForBackup reports a due restart waiting for a running backup to
	// finish (#13812); BackupWaitUntil is when it stops waiting, stops the
	// backup and restarts. LastError carries the same, prefixed
	// RebootWaitingForBackupReason. On the get_reboot_status result only: the
	// heartbeat's RebootStatusReport is unchanged.
	WaitingForBackup bool      `json:"waitingForBackup,omitempty"`
	BackupWaitUntil  time.Time `json:"backupWaitUntil,omitzero"`
}

// RebootOptions carries everything about a schedule that is not part of the
// pre-#3207 signature. A zero RebootOptions is exactly today's behaviour, which
// is what lets Schedule stay a thin wrapper and every old call site stay put.
type RebootOptions struct {
	Deferral DeferralPolicy
	// Prompt is the operator's replacement copy for the warnings (#8030). The
	// zero value keeps the built-in text. Callers pass it already sanitised
	// (SanitizeRebootPromptText); the manager only renders it.
	Prompt RebootPromptText
	// DeadlineAction is what a restart that cannot begin by the deadline does
	// (reboot_hold.go). The zero value is today's force.
	DeadlineAction DeadlineAction
	// SuspendBitLocker asks for BitLocker to be suspended immediately before
	// the OS restart (#12321); SuspendOwner is the command that asked. Both
	// are carried across a postponement, Restart now and an agent restart.
	SuspendBitLocker bool
	SuspendOwner     string
}

// NotifyFunc is called to send a notification to the logged-in user.
type NotifyFunc func(title, body, urgency string)

// RebootManager handles reboot scheduling, notification, and execution.
type RebootManager struct {
	// mu guards everything below it. Defer holds it for its whole
	// decide-reschedule-persist sequence — W3 fans the prompt out to every
	// helper session and takes the first answer, so simultaneous postponement
	// requests are the expected shape, not a hypothetical.
	mu               sync.Mutex
	state            RebootState
	notifyTimers     []*time.Timer
	osTimer          *time.Timer
	notifyFn         NotifyFunc
	promptFn         PromptFunc
	stopChan         chan struct{}
	stopped          bool
	maxRebootsPerDay int
	rebootHistory    []time.Time
	// osInvoked records that the OS shutdown countdown has actually been
	// started, so Cancel only tries to abort something that exists. Without it
	// Cancel would always fail on macOS, where abortOSReboot can never succeed.
	//
	// Set only AFTER execOSReboot returns successfully. Setting it before, as
	// this did originally, opened a window in which Cancel and a re-schedule both
	// took the abort path while there was still nothing to abort: the abort
	// "succeeded", the caller was told the reboot was off, and exec then ran and
	// took the machine down anyway. osInvoking covers that window instead.
	osInvoked bool
	// osInvoking is true from the moment runOSReboot commits to the shutdown
	// until execOSReboot returns. Nothing can be aborted in that window, so
	// Cancel, Defer and a re-schedule are all REFUSED there rather than handed a
	// success they cannot deliver — the same honesty rule Cancel already applies
	// to a platform whose abort cannot work.
	osInvoking bool
	// osInvokeDone is non-nil exactly while osInvoking is true, and is closed
	// when the invocation finishes. It is how Stop waits out a reboot that has
	// already been committed to the OS without holding mu across the exec.
	osInvokeDone chan struct{}
	// osAborting is true from the moment Cancel decides to abort an in-flight
	// OS countdown until abortOSReboot returns.
	//
	// Cancel runs the abort OUTSIDE the lock on purpose: it is an exec with a
	// thirty-second ceiling, and holding mu across it would stall State(),
	// every timer callback and every other operation for that long. The price
	// is a window in which the manager holds no OS countdown but a `shutdown
	// -c` is still in the air — and a schedule armed inside that window would
	// reach OSInvokeAt, register a NEW countdown, and then have the pending
	// abort silently cancel it. The manager would go on reporting a reboot the
	// OS had already been told to forget.
	//
	// So the window is closed by refusal rather than by holding the lock:
	// scheduleLockedAt declines while this is set, exactly as it declines while
	// osInvoking is set, and for the same reason — the manager cannot honour a
	// promise it is about to contradict.
	osAborting bool
	// osCountdownEnds is when the countdown osInvoked describes runs out, plus
	// flashguard.CountdownSlack. It stops OSCountdownArmed reporting a countdown
	// someone aborted outside Breeze for ever.
	osCountdownEnds time.Time
	// flashHeld is true while this schedule's OS invocation is held for a
	// firmware update. Cleared by every schedule and cancellation (cancelLocked).
	flashHeld bool
	// backupGate is the backup helper (#13812, reboot_backup_gate.go); nil
	// restarts without asking. backupDelayed is set once this schedule's OS
	// invocation has waited for, or stopped, a backup, so the restart is
	// announced again before it goes ahead. backupStopAt is when backup_stop
	// was sent; zero when none is in flight. Both cleared by cancelLocked.
	backupGate    BackupGate
	backupDelayed bool
	backupStopAt  time.Time
	// generation identifies the current schedule. time.Timer.Stop() does not
	// wait for an AfterFunc callback that has already started — those run on
	// their own goroutines — so stopping the timers is not enough on its own:
	// a Cancel racing the closing timer could return success and still have the
	// machine reboot, and a re-Schedule could have the superseded schedule's
	// callback fire against the new state. Every callback captures the
	// generation it was armed under and does nothing if it no longer matches.
	generation uint64

	// deferral is the budget the API sent with the current schedule, and
	// deferralsUsed how much of it this campaign has spent. Both are reset by
	// every Schedule: an absent policy must never mean "enabled".
	deferral      DeferralPolicy
	deferralsUsed int

	// promptText is the custom warning copy for the current schedule (#8030).
	// Reset by every Schedule, like deferral, and carried across the
	// re-schedules a user's own Postpone / Restart now trigger — otherwise the
	// first click would switch the remaining warnings back to English.
	promptText RebootPromptText

	// deadlineAction is the current schedule's (#11065 W06). Reset by every
	// Schedule and carried across a postponement and Restart now, like
	// promptText: a click must never turn a hold restart into a forced one.
	deadlineAction DeadlineAction

	// suspendBitLocker and suspendOwner are the current schedule's BitLocker
	// request (#12321), reset and carried exactly like deadlineAction.
	suspendBitLocker bool
	suspendOwner     string
	// beforeRestart is the BitLocker restart step; nil means
	// restartsuspend.Default(). A seam for tests.
	beforeRestart func(ctx context.Context, owner, source string, grace time.Duration) (*restartsuspend.Ticket, restartsuspend.Event, error)

	// surface is the restart card (#10190 W05; nil = today's ladder only).
	// campaign identifies the operator's restart the card belongs to: set by
	// every ScheduleWithOptions, kept by the re-plans a postponement or
	// Restart now make (see RestartRung.Campaign).
	surface  RestartSurface
	campaign uint64
	// lastUserAction is reported through State (RebootState.LastUserAction).
	lastUserAction *RebootUserAction

	// Injectable seams for deterministic tests, following the repo's nowFn
	// convention (sessionbroker.Broker, watchdog.Clock). afterFunc in
	// particular is what lets the notification ladder be asserted without
	// waiting real minutes — the plan's shortest schedule is a minute long.
	nowFn          func() time.Time
	afterFunc      func(time.Duration, func()) *time.Timer
	execOSReboot   func(grace time.Duration) error
	abortOSReboot  func() error
	historyPath    func() string
	deferralLedger func() string
	// bootID identifies the running boot, for the pending-restart record
	// (#12827). Nil: nothing is ever restored. stateFileTrusted replaces the
	// record's file-trust check (nil = readTrustedRecordFile).
	bootID           func() string
	stateFileTrusted func(path string) error
	// enrollment returns this agent's id (#12827): a record written under
	// another enrollment is never restored. Nil: nothing is restored.
	enrollment func() string
	// agentRun identifies this agent process and reads which agents started
	// since a record's writer (#12827). Zero: nothing is restored.
	agentRun AgentRun
	// reannounce is the restored campaign still owed an announcement to the
	// first session that connects (#12827); zero when none is owed.
	reannounce uint64
	// dropped is the pending restart the restore refused (#12833); nil when
	// none was.
	dropped *DroppedRestart
	// dueAnchor is the time a restored restart was first due, carried across
	// restores that moved it (#12827); zero for a time an operator or the
	// person set. The 24-hour cutoff counts from it.
	dueAnchor time.Time
}

// NewRebootManager creates a new RebootManager with circuit breaker protection
// and no interactive surface: every warning is a fire-and-forget notification,
// exactly as before #3207.
func NewRebootManager(notifyFn NotifyFunc, maxRebootsPerDay int) *RebootManager {
	return NewRebootManagerWithPrompt(notifyFn, nil, maxRebootsPerDay)
}

// NewRebootManagerWithPrompt adds the interactive seam. promptFn may be nil,
// which is the same manager NewRebootManager builds — a headless box, or a build
// with no helper, must still warn the user and still reboot on time.
func NewRebootManagerWithPrompt(notifyFn NotifyFunc, promptFn PromptFunc, maxRebootsPerDay int) *RebootManager {
	if maxRebootsPerDay <= 0 {
		maxRebootsPerDay = 3
	}
	rm := &RebootManager{
		notifyFn:         notifyFn,
		promptFn:         promptFn,
		stopChan:         make(chan struct{}),
		maxRebootsPerDay: maxRebootsPerDay,
		nowFn:            time.Now,
		afterFunc:        time.AfterFunc,
		execOSReboot:     execOSReboot,
		abortOSReboot:    abortOSReboot,
		historyPath:      rebootHistoryPath,
		deferralLedger:   deferralLedgerPath,
	}
	rm.loadRebootHistory()
	return rm
}

// State returns the current reboot state.
func (r *RebootManager) State() RebootState {
	r.mu.Lock()
	defer r.mu.Unlock()

	// Refresh pending reboot detection
	pending, _ := DetectPendingReboot()
	r.state.PendingReboot = pending
	st := r.state
	// osAborting is left out: Cancel has already cleared ScheduledAt by then,
	// so the heartbeat reports nothing either way.
	st.OSCountdownArmed = r.osCountdownRunningLocked()
	if r.lastUserAction != nil {
		a := *r.lastUserAction
		st.LastUserAction = &a
	}
	return st
}

// Schedule schedules a reboot after the given delay with a hard deadline.
//
// Cancels any schedule already in flight. That is a deliberate last-writer-wins:
// the API is the authority on when a device reboots, and a second dispatch
// carries a fresh reason. It does mean a user warned "15 minutes" by an earlier
// dispatch gets a new countdown — the new schedule's own lead notification
// (always emitted, #3197) is what tells them, which is precisely why the lead
// notification is unconditional rather than threshold-gated.
func (r *RebootManager) Schedule(delay time.Duration, deadline time.Time, reason, source string) error {
	return r.ScheduleWithOptions(delay, deadline, reason, source, RebootOptions{})
}

// ScheduleWithOptions is Schedule plus the #3207 deferral budget. Kept as a
// separate entry point rather than a wider Schedule signature so that every
// pre-existing caller — and every pre-existing test — keeps today's behaviour
// with no edit at all.
func (r *RebootManager) ScheduleWithOptions(delay time.Duration, deadline time.Time, reason, source string, opts RebootOptions) error {
	r.mu.Lock()
	if err := r.scheduleLocked(delay, deadline, reason, source, opts); err != nil {
		r.mu.Unlock()
		return err
	}
	// An operator's schedule is a new campaign; the re-plans of the
	// person's own Postpone / Restart now keep theirs (scheduleLockedAt).
	r.campaign = newCampaignID(r.nowFn())
	// On disk before the command reports success, so an agent restart from
	// here on re-arms this restart instead of dropping it (#12827).
	r.savePendingLocked("scheduling a restart")
	gate, ok := r.backupGate.(seedBackupGate)
	now := r.nowFn()
	r.mu.Unlock()
	if ok {
		gate.StopSeedRuns(now)
	}
	return nil
}

// leadRung says how a schedule's FIRST warning is delivered. An explicit
// parameter rather than a flag on the manager: a postponement is the only thing
// that quiets it, and a flag left set by a schedule that was then refused would
// silently strip the dialog from the next operator dispatch.
type leadRung int

const (
	// leadRungPrompts is an ordinary schedule: every rung the planner made
	// deferrable offers a postponement, the lead one included.
	leadRungPrompts leadRung = iota
	// leadRungWarnsOnly is a schedule the user's own postponement re-planned
	// (#4941). Its lead rung is armed at offset zero — the instant "not now" was
	// accepted — so a dialog there hands back the question that was just
	// answered, with the counter decremented. The warning still goes out; the
	// next offer arrives with a reminder rung.
	leadRungWarnsOnly
)

// scheduleLocked is the whole of ScheduleWithOptions with r.mu already held, so
// that Defer can run its checks and its re-schedule as ONE atomic step. Callers
// must hold r.mu.
func (r *RebootManager) scheduleLocked(delay time.Duration, deadline time.Time, reason, source string, opts RebootOptions) error {
	return r.scheduleLockedAt(r.nowFn(), delay, deadline, reason, source, opts, leadRungPrompts)
}

// scheduleLockedAt takes the instant the delay is measured from, so a caller
// that has already sampled the clock uses that ONE sample. Defer needs this:
// re-sampling here would place the reboot at (second sample + a delay computed
// against the first), which lands just past the deadline whenever the deferral
// was clamped to it — and arbitrarily past it if the wall clock steps. Callers
// must hold r.mu.
func (r *RebootManager) scheduleLockedAt(now time.Time, delay time.Duration, deadline time.Time, reason, source string, opts RebootOptions, lead leadRung) error {
	if r.stopped {
		return fmt.Errorf("reboot manager is stopped")
	}

	// Before anything is cancelled: a refused hold schedule leaves the current
	// one in place.
	if err := checkHoldSchedule(now, delay, deadline, opts.DeadlineAction); err != nil {
		return err
	}

	// The shutdown command is being handed to the OS right now. There is nothing
	// to abort yet and no way to recall it once it lands, so refuse rather than
	// arm a new schedule on top of a reboot that is already going to happen.
	if r.osInvoking {
		return fmt.Errorf("the restart command is being handed to the operating system and cannot be superseded")
	}

	// A cancellation's `shutdown -c` is still in flight. Arming a countdown now
	// would hand it to an abort that was never about it; see osAborting.
	if r.osAborting {
		return fmt.Errorf("a previous restart is being aborted and a new one cannot be scheduled until that completes")
	}

	// An OS-level countdown may already be running: runOSReboot fires at
	// OSInvokeAt, a minute before the machine actually goes down. That countdown
	// lives in the OS, not this process, so simply re-arming Go timers on top of
	// it would leave two reboots racing — and worse, would clear osInvoked and so
	// make a later Cancel() report success while the ORIGINAL countdown still
	// took the machine down at the old time. Abort it first, and refuse the
	// reschedule outright if it cannot be aborted rather than promising a new
	// time we cannot deliver (macOS has no cancel flag).
	if r.osInvoked {
		if r.abortOSReboot == nil {
			return fmt.Errorf("an OS reboot countdown is already running and cannot be aborted on this platform")
		}
		if err := r.abortOSReboot(); err != nil {
			return fmt.Errorf("an OS reboot countdown is already running and could not be aborted: %w", err)
		}
		log.Warn("aborted an in-flight OS reboot countdown to honour a new schedule")
		r.osInvoked = false
	}

	// Cancel any existing schedule (this bumps the generation, orphaning any
	// callback from the superseded schedule).
	r.cancelLocked()
	r.osInvoked = false
	gen := r.generation
	// A new time from a schedule, a postponement or Restart now is a new
	// promise; only a restore carries the old one (it sets this after).
	r.dueAnchor = time.Time{}

	plan := PlanReboot(delay)

	// Reset the budget from the incoming policy on every schedule. A schedule
	// that says nothing about deferral is not deferrable, whatever the previous
	// one allowed.
	r.deferral = opts.Deferral
	r.deferralsUsed = 0
	r.promptText = opts.Prompt
	r.deadlineAction = opts.DeadlineAction
	r.suspendBitLocker = opts.SuspendBitLocker
	r.suspendOwner = opts.SuspendOwner
	if opts.Deferral.Allowed {
		// Resume a count from a previous process lifetime, but only for THIS
		// campaign (same deadline). Best-effort: a missing ledger means zero,
		// which costs at most one extra postponement and can never push past
		// the deadline.
		r.deferralsUsed = LoadDeferralLedger(r.ledgerPath(), deadline, now)
	}

	r.state = RebootState{
		PendingReboot:        true,
		RebootScheduled:      true,
		ScheduledAt:          now.Add(plan.TotalDelay),
		Deadline:             deadline,
		Reason:               reason,
		Source:               source,
		NotificationsPlanned: len(plan.Notifications),
		DeferralAllowed:      opts.Deferral.Allowed,
		DeferralsUsed:        r.deferralsUsed,
		MaxDeferrals:         opts.Deferral.MaxDeferrals,
		DeferralMinutes:      opts.Deferral.DeferralMinutes,
		DeadlineAction:       string(opts.DeadlineAction),
		SuspendBitLocker:     opts.SuspendBitLocker,
		// LastError intentionally omitted: a fresh schedule clears any previous
		// failure, so the field describes only the most recent attempt.
	}

	var rungs []rebootRung
	if lead == leadRungWarnsOnly {
		rungs = planRebootRungsQuietLead(plan)
	} else {
		rungs = planRebootRungs(plan)
	}
	for _, rung := range rungs {
		rung := rung // capture for closure
		r.notifyTimers = append(r.notifyTimers, r.afterFunc(rung.notification.After, func() {
			r.emitNotification(gen, rung)
		}))
	}

	// The OS shutdown command runs at OSInvokeAt with OSGrace still to run, so
	// the OS countdown is the same one the closing notification announces. The
	// old code fired the closing toast on the line before `shutdown /r /t 0`,
	// which raced session teardown and never rendered.
	r.osTimer = r.afterFunc(plan.OSInvokeAt, func() {
		r.runOSReboot(gen, plan.OSGrace)
	})

	log.Info("reboot scheduled",
		"delay", plan.TotalDelay.String(),
		"notifications", len(plan.Notifications),
		"osInvokeAt", plan.OSInvokeAt.String(),
		"osGrace", plan.OSGrace.String(),
		"reason", reason,
		"source", source,
		"deferralAllowed", opts.Deferral.Allowed,
		"deferralsUsed", r.deferralsUsed,
		"maxDeferrals", opts.Deferral.MaxDeferrals)

	return nil
}

// Defer postpones the scheduled reboot by the policy's deferral window, clamped
// to the hard deadline. Returns the new delay, or an error whose message is
// intended to be shown to the user.
//
// Refused once osInvoked is true: past OSInvokeAt the countdown lives in the OS
// and abortOSReboot cannot be honoured on every platform (macOS BSD shutdown(8)
// has no cancel flag), so granting a deferral there would report success while
// the machine still went down — the same class of lie Cancel() documents.
func (r *RebootManager) Defer() (time.Duration, error) {
	return r.deferSchedule(nil)
}

// deferForGeneration is Defer bound to the schedule that was live when the
// caller started, refusing once that schedule has been superseded.
//
// The prompt needs this and the public Defer cannot provide it. A dialog blocks
// for up to two minutes, and Defer's own checks only ask whether SOME reboot is
// scheduled — so a user answering a prompt for the reboot that was replaced while
// they read it would postpone the REPLACEMENT and spend its budget. That is the
// same resurrection class Defer's comment describes for Cancel, one schedule
// along: not a reboot brought back from the dead, but a different administrator's
// reboot moved by a click that was never about it.
func (r *RebootManager) deferForGeneration(gen uint64) (time.Duration, error) {
	return r.deferSchedule(&gen)
}

// deferSchedule is the whole of Defer. gen, when non-nil, is the generation the
// caller's decision belongs to.
func (r *RebootManager) deferSchedule(gen *uint64) (time.Duration, error) {
	// ONE atomic section: check, re-schedule, record the increment and persist
	// it, without ever releasing mu. Every split version of this has a hole:
	//
	//   - Unlocking before re-entering ScheduleWithOptions lets a concurrent
	//     Cancel() succeed inside the gap, after which the re-schedule
	//     RESURRECTS the reboot the operator just cancelled. Not hypothetical —
	//     a technician cancelling from the console while the signed-in user
	//     answers the prompt is exactly the shape W3 creates, and widening the
	//     window by a millisecond reproduces it on the first iteration
	//     (TestDeferNeverResurrectsACancelledReboot).
	//   - Unlocking before the ledger write lets a concurrent schedule for the
	//     same campaign reload the stale on-disk count and hand back a
	//     postponement that was already spent.
	//
	// The cost is a small file write under the lock, which briefly blocks
	// State() and the timer callbacks. That is the right trade: the write is a
	// few syscalls, and the alternative is a budget the user can exceed.
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.stopped {
		return 0, fmt.Errorf("reboot manager is stopped")
	}
	if r.osInvoked || r.osInvoking {
		return 0, fmt.Errorf("the restart countdown has already started and cannot be postponed")
	}
	if r.osAborting {
		return 0, fmt.Errorf("this restart is being cancelled and can no longer be postponed")
	}
	if !r.state.RebootScheduled {
		return 0, fmt.Errorf("no reboot scheduled")
	}
	if gen != nil && *gen != r.generation {
		return 0, fmt.Errorf("the restart was cancelled or rescheduled while the prompt was open")
	}

	// One clock sample for both the decision and the re-schedule; see
	// scheduleLockedAt.
	now := r.nowFn()
	outcome := ComputeDeferral(r.deferral, r.deferralsUsed, now, r.state.ScheduledAt, r.state.Deadline)
	if !outcome.Granted {
		return 0, fmt.Errorf("%s", outcome.Reason)
	}
	deadline, reason, source := r.state.Deadline, r.state.Reason, r.state.Source
	used := r.deferralsUsed + 1
	policy := r.deferral
	promptText := r.promptText
	action := r.deadlineAction
	suspend, owner := r.suspendBitLocker, r.suspendOwner

	// Re-schedule under the same options: it cancels the in-flight timers, bumps
	// the generation and emits a fresh lead notification quoting the new time —
	// which is exactly how the user learns the countdown moved. That lead rung
	// warns WITHOUT opening a dialog (#4941): it fires at offset zero, so a
	// prompt there would hand back the question the user just answered.
	if err := r.scheduleLockedAt(now, outcome.NewDelay, deadline, reason, source,
		RebootOptions{Deferral: policy, Prompt: promptText, DeadlineAction: action,
			SuspendBitLocker: suspend, SuspendOwner: owner}, leadRungWarnsOnly); err != nil {
		return 0, err
	}

	// scheduleLockedAt reset the count from the ledger, so the increment is
	// re-applied after it. Ordering matters — do not fold this into the
	// re-schedule; TestDeferRefusesPastTheBudget pins it.
	r.deferralsUsed = used
	r.state.DeferralsUsed = used

	// The count and the moved schedule in one write (#12827).
	if err := r.persistPendingLocked(); err != nil {
		// Best-effort: losing the ledger costs the user an extra postponement
		// after an agent restart, it never lets them exceed the DEADLINE.
		log.Warn("failed to persist reboot deferral ledger",
			"path", r.ledgerPath(), "deadline", deadline, "used", used, "error", err)
	}
	log.Info("reboot postponed by user",
		"newDelay", outcome.NewDelay.String(), "used", used, "max", policy.MaxDeferrals,
		"leadPromptSuppressed", true)
	return outcome.NewDelay, nil
}

// ledgerPath resolves the deferral ledger location through the seam every
// constructor sets. Empty for a manager built as a struct literal (tests),
// which persists nothing: since #12827 every schedule writes the ledger, and a
// test must never reach the real agent data dir.
func (r *RebootManager) ledgerPath() string {
	if r.deferralLedger != nil {
		return r.deferralLedger()
	}
	return ""
}

// ErrNoRebootScheduled is what Cancel returns when there was nothing to cancel:
// no schedule and no OS countdown. The restart the caller wanted gone is gone,
// so the cancel_reboot handler reports this as a successful no-op (#10186). It
// must never be returned while a reboot may still happen — those refusals keep
// their own errors so they stay failures.
var ErrNoRebootScheduled = errors.New("no reboot scheduled")

// Cancel cancels a scheduled reboot. It returns ErrNoRebootScheduled when
// nothing was pending.
//
// The gate deliberately admits r.osInvoked as well as r.state.RebootScheduled.
// runOSReboot clears RebootScheduled *before* it invokes the OS command, so for
// the whole OSGrace window — the final minute, when the OS countdown is really
// running and abortOSReboot is the only thing that can still stop the machine —
// RebootScheduled is already false. Gating on RebootScheduled alone made the
// abort path unreachable in precisely the scenario it exists for, and returned a
// misleading "no reboot scheduled" while a countdown was live.
func (r *RebootManager) Cancel() error {
	r.mu.Lock()
	// The shutdown command is mid-flight. abortOSReboot has nothing to abort yet,
	// so running it here would report a cancellation that never happened while
	// exec still took the machine down. Refuse instead — the window is the length
	// of one exec call.
	if r.osInvoking {
		r.mu.Unlock()
		return fmt.Errorf("the restart command is being handed to the operating system and can no longer be cancelled")
	}
	// An earlier Cancel cleared the schedule and is aborting the OS countdown
	// outside the lock. Nothing is left for this call to do, but that abort can
	// still fail and leave the machine going down, so "nothing scheduled" —
	// which the handler reports as success — would be premature. The first
	// Cancel reports the outcome.
	if r.osAborting {
		r.mu.Unlock()
		return fmt.Errorf("this restart is already being cancelled; the operating system countdown is still being aborted")
	}
	if !r.state.RebootScheduled && !r.osInvoked {
		r.mu.Unlock()
		return ErrNoRebootScheduled
	}
	surface, campaign := r.surface, r.campaign
	r.cancelLocked()
	r.state.RebootScheduled = false
	r.state.ScheduledAt = time.Time{}
	r.state.Deadline = time.Time{}
	r.state.NotificationsPlanned = 0
	// A cancelled reboot has no budget left to spend, and no deadline to clamp
	// one against. Clearing both the reported and the internal copy keeps the
	// two from disagreeing if a prompt answer arrives after the cancellation.
	r.deferral = DeferralPolicy{}
	r.deferralsUsed = 0
	r.promptText = RebootPromptText{}
	r.deadlineAction = DeadlineActionForce
	r.suspendBitLocker, r.suspendOwner = false, ""
	r.state.SuspendBitLocker = false
	r.state.DeadlineAction = ""
	r.state.DeferralAllowed = false
	r.state.DeferralsUsed = 0
	r.state.MaxDeferrals = 0
	r.state.DeferralMinutes = 0
	// Off disk too, before the lock is released: an agent restart from here
	// on must not bring the cancelled restart back (#12827).
	r.dropPendingLocked("cancelling a restart")
	abort := r.abortOSReboot
	osInvoked := r.osInvoked
	r.osInvoked = false
	// Claim the abort window before releasing the lock, so nothing can arm a
	// countdown that the abort below would then kill. See osAborting.
	aborting := osInvoked && abort != nil
	if aborting {
		r.osAborting = true
	}
	r.mu.Unlock()

	// Abort an OS-level countdown, but only if one was actually started — i.e.
	// the schedule already passed OSInvokeAt. Before that the Go timers above
	// were the whole schedule and there is nothing for the OS to abort. The
	// distinction matters because not every platform can abort at all (BSD
	// shutdown(8), so macOS, has no cancel flag), and an unconditional attempt
	// would make every cancellation there look like a failure.
	if !aborting {
		r.tellCancelled(surface, campaign)
		endRestartHold()
		return nil
	}
	err := abort()
	r.mu.Lock()
	r.osAborting = false
	r.mu.Unlock()
	if err != nil {
		// The machine may still go down: the card must not say "cancelled".
		log.Warn("reboot cancelled locally but the OS countdown could not be aborted", "error", err)
		return fmt.Errorf("reboot schedule cleared, but the OS countdown could not be aborted: %w", err)
	}
	r.tellCancelled(surface, campaign)
	endRestartHold()
	return nil
}

// endRestartHold ends a flash guard restart hold once the restart it waited for
// is called off (#14541): staged firmware still applies at whatever restart
// comes later, and the hold would otherwise keep agent upgrades and shutdowns
// waiting until its TTL. A running flash is never a restart hold, so this
// cannot release one.
func endRestartHold() {
	if _, err := flashguard.Default().CancelRestartHold(); err != nil {
		log.Warn("could not end the firmware restart hold; it ends at its TTL", "error", err.Error())
	}
}

// tellOSRestartFailed withdraws the after-the-fact entry of a restart the OS
// never started. Called with no lock held.
func (r *RebootManager) tellOSRestartFailed(surface RestartSurface, campaign uint64) {
	if surface != nil && campaign != 0 {
		surface.OSRestartFailed(campaign)
	}
}

// tellCancelled withdraws the restart card of a cancelled campaign. Called
// with no lock held, and only once the restart is really off.
func (r *RebootManager) tellCancelled(surface RestartSurface, campaign uint64) {
	if surface != nil && campaign != 0 {
		surface.Cancelled(campaign)
	}
}

// Stop stops the reboot manager and cancels any pending reboot.
//
// One reboot it deliberately does NOT cancel: one whose shutdown command has
// already been handed to the operating system. Past that point the countdown
// lives in the OS, not in this process, and no platform can be relied on to
// recall it (BSD shutdown(8), so macOS, has no cancel flag) — the same honesty
// rule Cancel documents. Stop's obligation is therefore not to stop it but to
// refuse to RETURN while the invocation is mid-flight: a Stop that returned
// there told its caller the manager was quiescent moments before the machine
// went down, and agent shutdown would then race a reboot it did not know about.
//
// The wait is bounded twice over. runOSReboot always clears osInvoking, success
// or failure, and the shutdown invocation it wraps carries its own thirty-second
// ceiling — but the invocation window also spans saveRebootHistory, a file write
// with no deadline of its own, so a wedged filesystem could otherwise park Stop
// forever. stopInvokeWaitTimeout is the backstop for that: past it, Stop gives
// up the guarantee and says so, rather than never returning.
func (r *RebootManager) Stop() {
	r.mu.Lock()
	if r.stopped {
		// Already stopped. Still wait out an invocation in flight, so a second
		// caller gets the same guarantee as the first.
		done := r.osInvokeDone
		r.mu.Unlock()
		waitForOSInvoke(done)
		return // avoid double-close on stopChan
	}
	r.stopped = true
	r.cancelLocked()
	close(r.stopChan)
	// Read under the lock and waited on outside it: runOSReboot needs mu to
	// close this channel, so waiting while holding mu would deadlock.
	done := r.osInvokeDone
	r.mu.Unlock()

	waitForOSInvoke(done)
}

// stopInvokeWaitTimeout bounds Stop's wait for a committed OS reboot. Comfortably
// past osRebootCommandTimeout, so it only ever fires when something outside the
// shutdown command itself has wedged.
var stopInvokeWaitTimeout = 60 * time.Second

// waitForOSInvoke blocks until a committed OS reboot invocation finishes, or
// until the backstop expires.
func waitForOSInvoke(done <-chan struct{}) {
	if done == nil {
		return
	}
	timer := time.NewTimer(stopInvokeWaitTimeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		// Loud: the caller is about to proceed believing the manager is
		// quiescent while a shutdown may still be in flight, which is exactly
		// the state this wait exists to prevent.
		log.Error("gave up waiting for an in-flight OS reboot invocation; "+
			"agent shutdown continues while a restart may still fire",
			"waited", stopInvokeWaitTimeout.String())
	}
}

// cancelLocked stops the in-flight timers and bumps the generation so any
// callback already running is orphaned. Callers must hold r.mu.
func (r *RebootManager) cancelLocked() {
	r.generation++
	if r.osTimer != nil {
		r.osTimer.Stop()
		r.osTimer = nil
	}
	for _, t := range r.notifyTimers {
		t.Stop()
	}
	r.notifyTimers = nil
	if r.flashHeld {
		r.flashHeld = false
		r.state.LastError = ""
	}
	if r.backupDelayed || !r.backupStopAt.IsZero() {
		r.clearBackupDelayLocked()
		r.state.LastError = ""
	}
}

// recentRebootsLocked counts the restarts in the 24 hours before now, the
// number the circuit breaker compares to maxRebootsPerDay. Callers hold r.mu.
func (r *RebootManager) recentRebootsLocked(now time.Time) int {
	cutoff := now.Add(-24 * time.Hour)
	n := 0
	for _, t := range r.rebootHistory {
		if t.After(cutoff) {
			n++
		}
	}
	return n
}

// emitNotification delivers one rung of the warning ladder, as an interactive
// prompt when this rung may offer a postponement and as a plain notification
// otherwise.
//
// Nothing here holds r.mu across the delivery. The prompt blocks for up to
// maxRebootPromptWindow, and holding the lock would stall State(), Cancel(), the
// OS timer callback and every sibling rung behind a dialog nobody is looking at.
func (r *RebootManager) emitNotification(gen uint64, rung rebootRung) {
	n := rung.notification

	r.mu.Lock()
	if r.stopped || gen != r.generation {
		r.mu.Unlock()
		return
	}
	// A rung firing after a hold schedule's window closed (the machine slept)
	// would warn of a restart that will not happen. Drop it here instead.
	if now := r.nowFn(); r.holdOverdueLocked(now) {
		held := r.dropHeldLocked(now)
		r.mu.Unlock()
		held.announce(r)
		return
	}
	// The closing rung fires with the OS timer, which will refuse a restart the
	// breaker blocks and say so. Presenting "Restarting now" beside that message
	// contradicts it, so the closing rung stands down. Once the OS path has
	// committed, the count includes this restart and the warning must show.
	if rung.final && !r.osInvoking && !r.osInvoked && r.recentRebootsLocked(r.nowFn()) >= r.maxRebootsPerDay {
		r.mu.Unlock()
		return
	}
	notifyFn := r.notifyFn
	promptFn := r.promptFn
	policy := r.deferral
	used := r.deferralsUsed
	promptText := r.promptText
	// ComputeDeferral is the single authority on whether a postponement is
	// available, so the button offered here can never be one Defer() would then
	// refuse. It is pure, so calling it under the lock costs nothing.
	canPostpone := policy.Allowed && ComputeDeferral(
		policy, used, r.nowFn(), r.state.ScheduledAt, r.state.Deadline).Granted
	r.state.NotifiedUser = true
	r.state.NotificationSent = r.nowFn()
	surface := r.surface
	var card RestartRung
	if surface != nil {
		card = r.restartRungLocked(rung.final, !rung.quietLead)
	}
	r.mu.Unlock()

	title, text := applyRebootPromptText(n, promptText)
	body := rebootPromptBody(text, rebootDeferralNote(policy, used, canPostpone))

	// The restart card first (#10190 W05). A rung it took is drawn, updated
	// and decided on the card; only a rung it did not take goes out below,
	// exactly as before.
	if surface != nil {
		card.LegacyTitle, card.LegacyBody, card.LegacyUrgency = title, body, n.Urgency
		if surface.ShowRung(card) {
			return
		}
	}

	offerPrompt := rung.deferrable && promptFn != nil && canPostpone
	if !offerPrompt {
		if notifyFn != nil {
			notifyFn(title, body, n.Urgency)
		}
		return
	}

	actions := []string{
		rebootActionRestartNowLabel(n, promptText),
		rebootActionPostpone(time.Duration(policy.DeferralMinutes) * time.Minute),
	}
	if actions[0] == actions[1] {
		// A custom label identical to the postponement label would make the two
		// buttons indistinguishable, and the switch below would read a Postpone
		// click as Restart now. Keep the built-in label instead.
		actions[0] = RebootActionRestartNow
	}
	clicked, shown := promptFn(title, body, n.Urgency, actions, rung.promptWindow)
	if !shown {
		// The prompt reached nobody: no helper session, an IPC failure, or a
		// helper that could put nothing on screen. The user must still be TOLD,
		// so fall back to the notification this rung would have sent with
		// deferral off. Without this the interactive path SWALLOWS every
		// deferrable rung on any device with no signed-in helper — a headless
		// server, a Windows box at the logon screen, a crashed helper — leaving
		// only the closing notice and quietly reintroducing #3197 for exactly the
		// machines the ladder was written for.
		if notifyFn != nil {
			notifyFn(title, body, n.Urgency)
		}
		return
	}

	switch clicked {
	case "":
		// No decision. Proceed exactly as scheduled — silence is never a
		// postponement and never an acceleration. The prompt itself was the
		// warning, so nothing more is emitted.
	case actions[0]:
		// The label we sent, which is the operator's custom one when set.
		if err := r.restartNow(gen); err != nil {
			log.Warn("could not honour Restart now", "error", err.Error())
			r.notifyUser("Restart Could Not Be Started", err.Error(), "critical")
		} else {
			r.recordUserAction(UserActionRestartNow, legacyPromptRenderer())
		}
	case actions[1]:
		// Compared against the label we sent rather than a well-known constant:
		// the helper echoes back a string, and only the exact offer counts.
		if _, err := r.deferForGeneration(gen); err != nil {
			// Refused after the fact — the operator cancelled or replaced the
			// schedule while the dialog was open, or the deadline moved. Say so
			// rather than leaving the click looking like it worked.
			log.Info("postponement refused", "reason", err.Error())
			r.notifyUser("Restart Cannot Be Postponed", err.Error(), "critical")
		} else {
			r.recordUserAction(UserActionPostponed, legacyPromptRenderer())
		}
	default:
		log.Warn("reboot prompt returned a label that was never offered", "clicked", clicked)
	}
}

// notifyUser sends a one-off notification outside the ladder, used to tell the
// user why a button they pressed did not do what it promised.
func (r *RebootManager) notifyUser(title, body, urgency string) {
	r.mu.Lock()
	notifyFn := r.notifyFn
	r.mu.Unlock()
	if notifyFn != nil {
		notifyFn(title, body, urgency)
	}
}

// restartNow collapses the countdown to the shortest schedule the planner allows.
//
// NOT an immediate reboot: PlanReboot(MinRebootDelay) still emits the closing
// notice and still hands the OS a non-zero grace, which is the race #3197 exists
// to prevent. The deferral policy is carried over so a user who changes their
// mind at the new lead rung is not silently locked out.
//
// gen is checked under the lock because ScheduleWithOptions has no generation
// check of its own: a "Restart now" answered after the operator cancelled would
// otherwise arm a brand-new reboot they had just called off — the same
// resurrection hazard Defer() documents.
func (r *RebootManager) restartNow(gen uint64) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.stopped {
		return fmt.Errorf("reboot manager is stopped")
	}
	if gen != r.generation || !r.state.RebootScheduled {
		return fmt.Errorf("the restart was cancelled or rescheduled while the prompt was open")
	}
	if err := r.scheduleLockedAt(r.nowFn(), MinRebootDelay, r.state.Deadline,
		r.state.Reason, r.state.Source,
		RebootOptions{Deferral: r.deferral, Prompt: r.promptText, DeadlineAction: r.deadlineAction,
			SuspendBitLocker: r.suspendBitLocker, SuspendOwner: r.suspendOwner}, leadRungPrompts); err != nil {
		return err
	}
	// scheduleLockedAt reloaded the count from the ledger, which agrees with
	// memory because every change to it is written; persist the new time.
	r.savePendingLocked("Restart now")
	return nil
}

func (r *RebootManager) runOSReboot(gen uint64, grace time.Duration) {
	r.mu.Lock()

	if r.stopped || gen != r.generation {
		// Cancelled, stopped, or superseded while this callback was starting.
		r.mu.Unlock()
		return
	}
	// A hold schedule past its window close is dropped before the guard is
	// asked to admit a power action it would not take: a flash that ran past
	// the close, or a machine that slept through it.
	if now := r.nowFn(); r.holdOverdueLocked(now.Add(grace)) {
		held := r.dropHeldLocked(now)
		r.mu.Unlock()
		held.announce(r)
		return
	}
	gate := r.backupGate
	r.mu.Unlock()

	// A running backup is waited for, then stopped, before the OS is told
	// (#13812). Asked on every restart; false means the next check is armed.
	if gate != nil && !r.backupGateAdmits(gen, grace, gate) {
		return
	}

	// Admission touches the disk, so it runs outside the lock; the checks above
	// are repeated once it returns. It is held through the OS invocation below,
	// so a flash cannot start between this check and the shutdown.
	done, admitErr := flashguard.Default().AdmitPowerAction("scheduled_reboot")

	r.mu.Lock()
	if r.stopped || gen != r.generation {
		r.mu.Unlock()
		if done != nil {
			done()
		}
		return
	}
	// Admission touched the disk; the window may have closed meanwhile.
	if now := r.nowFn(); r.holdOverdueLocked(now.Add(grace)) {
		held := r.dropHeldLocked(now)
		r.mu.Unlock()
		if done != nil {
			done()
		}
		held.announce(r)
		return
	}
	if admitErr != nil {
		// Hold, and ask again. The schedule stays live, so Cancel, Defer and a
		// re-schedule all still work, and a reboot that has not happened does not
		// count against the circuit breaker below.
		if !r.flashHeld {
			log.Info("reboot held until the firmware update finishes", "reason", admitErr.Error())
		}
		r.flashHeld = true
		r.state.LastError = "held: a firmware update is in progress"
		r.osTimer = r.afterFunc(flashHoldRetryInterval, func() {
			r.runOSReboot(gen, grace)
		})
		r.mu.Unlock()
		return
	}
	defer done()
	resumingFromHold := r.flashHeld
	if resumingFromHold {
		r.flashHeld = false
		r.state.LastError = ""
	}
	resumingFromBackup := r.backupDelayed
	if resumingFromBackup {
		r.clearBackupDelayLocked()
		r.state.LastError = ""
	}

	// Circuit breaker: check reboot frequency
	now := r.nowFn()
	recentCount := r.recentRebootsLocked(now)

	if recentCount >= r.maxRebootsPerDay {
		r.state.RebootScheduled = false
		r.state.LastError = fmt.Sprintf("blocked by circuit breaker: %d reboots in 24h (max %d)",
			recentCount, r.maxRebootsPerDay)
		// A blocked restart is over; an agent restart must not re-arm it.
		r.dropPendingLocked("the circuit breaker blocking a restart")
		notifyFn := r.notifyFn
		maxPerDay := r.maxRebootsPerDay
		surface, campaign := r.surface, r.campaign
		r.mu.Unlock()
		r.tellCancelled(surface, campaign)

		log.Warn("reboot blocked by circuit breaker",
			"recentReboots", recentCount, "maxPerDay", maxPerDay)

		if notifyFn != nil {
			notifyFn("Restart Blocked",
				fmt.Sprintf("Too many restarts detected (%d in 24h, max %d). Restart cancelled to prevent a restart loop.",
					recentCount, maxPerDay),
				"critical")
		}
		return
	}

	// #12321: the BitLocker step runs at the restart itself — after the flash
	// guard's admission and the circuit breaker, before the attempt counts —
	// so a refusal is neither a restart attempt nor a "restarted" entry.
	var ticket *restartsuspend.Ticket
	if r.suspendBitLocker {
		owner := r.suspendOwner
		before := r.beforeRestart
		if before == nil {
			before = restartsuspend.Default().BeforeRestart
		}
		r.mu.Unlock()
		t, _, stepErr := before(context.Background(), owner, "schedule_reboot", grace)
		r.mu.Lock()
		// The step ran outside the lock: the schedule may have been cancelled or
		// replaced meanwhile. Checked before the refusal, so a refusal never
		// clears a replacement schedule whose timer is still armed.
		if r.stopped || gen != r.generation {
			r.mu.Unlock()
			if stepErr == nil {
				t.Failed(context.Background())
			}
			return
		}
		if stepErr != nil {
			r.state.RebootScheduled = false
			r.state.LastError = "restart refused: " + stepErr.Error()
			r.dropPendingLocked("BitLocker suspend refusing the restart")
			surface, campaign := r.surface, r.campaign
			r.mu.Unlock()
			r.tellOSRestartFailed(surface, campaign)
			log.Warn("scheduled restart refused: BitLocker could not be suspended", "error", stepErr.Error())
			return
		}
		ticket = t
		// A hold may also have run past its window while the step ran.
		if stepNow := r.nowFn(); r.holdOverdueLocked(stepNow.Add(grace)) {
			held := r.dropHeldLocked(stepNow)
			r.mu.Unlock()
			ticket.Failed(context.Background())
			held.announce(r)
			return
		}
		now = r.nowFn()
	}

	// Record this reboot
	r.rebootHistory = append(r.rebootHistory, now)
	r.state.RebootScheduled = false
	// osInvoking, NOT osInvoked: the shutdown command has not been issued yet.
	// Marking it invoked here — as this did originally — meant that for the whole
	// duration of the exec call, Cancel() and a re-schedule both took the abort
	// path, abortOSReboot found nothing to abort and returned success, and the
	// machine then went down anyway at the original time. Only exec's own success
	// promotes this to osInvoked, from which point the abort is real.
	r.osInvoking = true
	// Opened here, under the same lock hold that passed the stopped/generation
	// check, so there is no instant at which the reboot is committed but Stop
	// cannot see that it must wait.
	r.osInvokeDone = make(chan struct{})
	exec := r.execOSReboot
	surface, campaign := r.surface, r.campaign
	resumeNotifyFn := r.notifyFn
	r.mu.Unlock()

	// The ladder's closing notice may be hours old by now, and no reboot is ever
	// silent.
	if resumeNotifyFn != nil {
		switch {
		case resumingFromHold:
			resumeNotifyFn(flashHoldResumeTitle, flashHoldResumeBody, "critical")
		case resumingFromBackup:
			resumeNotifyFn(backupResumeTitle, backupResumeBody, "critical")
		}
	}

	// The restart now belongs to the OS. Clear the record before the command
	// runs, so neither an agent stopped inside the grace minute nor a failed
	// invocation re-arms it on the next start (#12827). Outside the lock, like
	// the history write below, so a slow disk cannot stall State() or Stop;
	// osInvoking refuses every other schedule, postponement, cancel and
	// restore meanwhile, so nothing else writes the record. If it fails, the
	// boot id is the backstop: after the restart the record is from an
	// earlier boot and is discarded.
	r.dropPendingLocked("handing a restart to the operating system")

	// Persist history before rebooting
	r.saveRebootHistory()

	// The after-the-fact list entry ("Your computer restarted at …") must be
	// on disk before the OS command: past it the process may not get
	// another chance (spec §3.2).
	if surface != nil && campaign != 0 {
		surface.BeforeOSRestart(campaign, now.Add(grace))
	}

	if exec == nil {
		log.Error("no OS reboot implementation for this platform")
		r.mu.Lock()
		r.finishOSInvokeLocked()
		r.state.LastError = "no OS reboot implementation for this platform"
		r.mu.Unlock()
		ticket.Failed(context.Background())
		r.tellOSRestartFailed(surface, campaign)
		return
	}
	err := exec(grace)
	r.mu.Lock()
	r.finishOSInvokeLocked()
	if err != nil {
		r.state.LastError = fmt.Sprintf("OS reboot invocation failed: %v", err)
		r.mu.Unlock()
		ticket.Failed(context.Background())
		r.tellOSRestartFailed(surface, campaign)
		// A failed shutdown invocation used to be discarded entirely: the old
		// code called exec.Command(...).Run() and ignored the error, so a
		// blocked or missing shutdown binary looked identical to a reboot.
		log.Error("failed to invoke OS reboot", "error", err, "grace", grace.String())
		return
	}
	r.osInvoked = true
	r.osCountdownEnds = now.Add(grace + flashguard.CountdownSlack)
	r.mu.Unlock()
	ticket.Issued()
}

// OSCountdownArmed reports whether the OS has been, or is being, told to go down,
// or an abort of that is still in the air. A schedule still on this manager's own
// timers does not count: it would hold for a flash rather than interrupt one.
func (r *RebootManager) OSCountdownArmed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.osAborting {
		return true
	}
	return r.osCountdownRunningLocked()
}

// osCountdownRunningLocked: the OS is being, or has been, told to go down and
// that countdown has not run out (osCountdownEnds bounds a countdown aborted
// outside Breeze). Callers must hold r.mu.
func (r *RebootManager) osCountdownRunningLocked() bool {
	return r.osInvoking || (r.osInvoked && r.nowFn().Before(r.osCountdownEnds))
}

// finishOSInvokeLocked releases the invocation window: it clears osInvoking and
// wakes any Stop that is waiting the invocation out. Callers must hold r.mu,
// and must call it on EVERY path out of the invocation — a missed call leaves
// Stop blocked until the process exits. Callers must hold r.mu.
func (r *RebootManager) finishOSInvokeLocked() {
	r.osInvoking = false
	if r.osInvokeDone != nil {
		close(r.osInvokeDone)
		r.osInvokeDone = nil
	}
}

func rebootHistoryPath() string {
	return filepath.Join(config.GetDataDir(), "reboot_history.json")
}

func (r *RebootManager) loadRebootHistory() {
	data, err := os.ReadFile(r.historyPath())
	if err != nil {
		return
	}

	var history []time.Time
	if err := json.Unmarshal(data, &history); err != nil {
		// Loud, not Debug: the history file IS the reboot-loop circuit breaker's
		// memory, so a corrupt file silently resets the count to zero and
		// disarms the one protection against rebooting a machine repeatedly.
		log.Warn("reboot history file is unreadable; circuit-breaker count resets to zero",
			"path", r.historyPath(), "error", err)
		return
	}

	// Only keep entries from last 24 hours
	cutoff := r.nowFn().Add(-24 * time.Hour)
	filtered := make([]time.Time, 0, len(history))
	for _, t := range history {
		if t.After(cutoff) {
			filtered = append(filtered, t)
		}
	}

	r.rebootHistory = filtered
}

func (r *RebootManager) saveRebootHistory() {
	r.mu.Lock()
	history := make([]time.Time, len(r.rebootHistory))
	copy(history, r.rebootHistory)
	r.mu.Unlock()

	data, err := json.Marshal(history)
	if err != nil {
		return
	}

	path := r.historyPath()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		log.Debug("failed to create reboot history dir", "error", err)
		return
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		log.Debug("failed to write reboot history", "error", err)
	}
}
