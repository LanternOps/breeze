// The backup gate in front of an agent-initiated restart (#13812).
//
// A patch reboot used to restart the machine in the middle of a backup: the
// run was lost and recorded as a helper crash. The self-update path already
// asked whether the backup helper was busy; the reboot path did not.
//
// Now, when the OS invocation is due, the manager asks the backup helper
// (BackupGate) whether a run is in flight, on every restart, and:
//
//   - idle: the restart goes ahead exactly as before;
//   - busy, and the schedule allows deferral: it waits, inside the limits the
//     schedule already has: the deadline and the maximum deferral. The wait
//     ends early enough for the stop below and the OS grace to finish by the
//     deadline. The state says it is waiting and until when;
//   - busy at that limit, or the schedule allows no deferral: it sends the
//     job-targeted backup_stop, waits at most backupStopDrainWait for the helper
//     to drain, and restarts whether or not it did. A restart that comes due
//     with no room left to wait (no deferral, or a deadline equal to the
//     scheduled time) stops at once, so it can land up to backupStopDrainWait
//     after its deadline: that is the bounded stop, not a wait.
//
// A restart the agent did not start (the user, the OS) is not gated here.
//
// Untagged, like the rest of the manager, so it tests on every platform.
package patching

import (
	"fmt"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
)

// BackupGate is the agent's backup helper as the restart path sees it.
type BackupGate interface {
	// BackupIdle reports that no backup run is in flight. It is the same idle
	// signal the self-update path uses before it replaces the helper.
	BackupIdle() bool
	// StopBackupsForRestart sends the job-targeted backup_stop for every run in
	// flight, recording that the restart ended them, and returns without
	// waiting for them to drain: the manager polls BackupIdle for that.
	StopBackupsForRestart()
}

const (
	// RebootWaitingForBackupReason prefixes RebootState.LastError while a due
	// restart waits for a running backup.
	RebootWaitingForBackupReason = "waiting_for_backup"
	// RebootStoppingBackupReason prefixes it while the backup is being stopped.
	RebootStoppingBackupReason = "stopping_backup"

	// backupWaitRetryInterval is how often a restart waiting for a backup asks
	// again; the restart goes ahead at most this long after the backup ends.
	backupWaitRetryInterval = time.Minute
	// backupStopPollInterval is how often the manager checks whether the
	// stopped backup has drained.
	backupStopPollInterval = time.Second
	// backupStopDrainWait bounds the wait for a stopped backup to drain: the
	// helper's own targeted-stop drain (cmd/breeze-backup backupStopDrainTimeout).
	// The helper gives the run no longer than this to unwind, so waiting longer
	// would gain nothing.
	backupStopDrainWait = backupipc.BackupStopDrainTimeout

	backupWaitTitle   = "Restart Delayed"
	backupWaitBody    = "A backup is running, so the restart waits for it to finish. If it is still running at %s, it is stopped and your computer restarts."
	backupResumeTitle = "Restarting Shortly"
	backupResumeBody  = "The backup that delayed the restart has finished or was stopped. Your computer will restart shortly. Save your work now."
)

// SetBackupGate wires the backup helper in. Nil (the default) restarts without
// asking, as before #13812.
func (r *RebootManager) SetBackupGate(g BackupGate) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.backupGate = g
}

// backupWaitLimitLocked is when a restart stops waiting for a backup and stops
// it instead. Zero when the schedule allows no wait. It is the earlier of the
// deadline and the current scheduled time plus the full deferral budget, less
// the stop budget and the OS grace. ScheduledAt moves with each postponement,
// so once some are used the budget term is looser than the API's deadline,
// which is then the real cap. Callers hold r.mu.
func (r *RebootManager) backupWaitLimitLocked(grace time.Duration) time.Time {
	p := r.deferral
	if !p.Allowed || p.MaxDeferrals <= 0 || p.DeferralMinutes <= 0 || r.state.Deadline.IsZero() {
		return time.Time{}
	}
	limit := r.state.Deadline
	if maxDeferral := r.state.ScheduledAt.Add(time.Duration(p.MaxDeferrals*p.DeferralMinutes) * time.Minute); maxDeferral.Before(limit) {
		limit = maxDeferral
	}
	return limit.Add(-backupStopDrainWait - grace)
}

// armBackupCheckLocked re-runs the OS invocation after d, under the same
// generation, so a cancel or a new schedule orphans it. Callers hold r.mu.
func (r *RebootManager) armBackupCheckLocked(gen uint64, grace, d time.Duration) {
	r.osTimer = r.afterFunc(d, func() {
		r.runOSReboot(gen, grace)
	})
}

// isBackupGateStatus reports whether LastError is the gate's own status text.
func isBackupGateStatus(s string) bool {
	return strings.HasPrefix(s, RebootWaitingForBackupReason) || strings.HasPrefix(s, RebootStoppingBackupReason)
}

// clearBackupDelayLocked forgets this schedule's backup wait or stop. Callers
// hold r.mu.
func (r *RebootManager) clearBackupDelayLocked() {
	r.backupDelayed = false
	r.backupStopAt = time.Time{}
	r.state.WaitingForBackup = false
	r.state.BackupWaitUntil = time.Time{}
}

// backupGateAdmits decides whether the OS invocation may go ahead now. False
// means it has armed the next check (or the schedule is gone). Called with no
// lock held: BackupIdle and StopBackupsForRestart reach the session broker.
func (r *RebootManager) backupGateAdmits(gen uint64, grace time.Duration, gate BackupGate) bool {
	idle := gate.BackupIdle()
	var seedUntil time.Time
	var ordinary bool
	seeds, ok := gate.(seedBackupGate)
	if ok && !idle {
		seedUntil, ordinary = seeds.StopSeedRuns(r.nowFn())
	}

	r.mu.Lock()
	if r.stopped || gen != r.generation {
		r.mu.Unlock()
		return false
	}
	now := r.nowFn()
	// Go ahead when the helper is idle (a stop that drained, or a backup that
	// ended by itself), and when the circuit breaker is about to refuse this
	// restart (runOSReboot): a backup is neither waited for nor stopped for a
	// restart that will not happen. backupDelayed stays set, so a restart that
	// did wait is announced again before it goes ahead.
	if idle || r.recentRebootsLocked(now) >= r.maxRebootsPerDay {
		delayed, stopSent, until := r.backupDelayed, !r.backupStopAt.IsZero(), r.state.BackupWaitUntil
		r.backupStopAt = time.Time{}
		r.state.WaitingForBackup = false
		r.state.BackupWaitUntil = time.Time{}
		if delayed && isBackupGateStatus(r.state.LastError) {
			r.state.LastError = ""
		}
		r.mu.Unlock()
		if delayed && idle {
			log.Info("restart no longer held by a backup", "backupStopped", stopSent,
				"waitedUntilLimit", !until.IsZero() && !now.Before(until))
		}
		return true
	}

	// A seed has already been asked to publish. Never add the ordinary
	// stop drain on top of its grace, or extend an urgent restart.
	if !seedUntil.IsZero() && !ordinary && r.backupStopAt.IsZero() {
		limit := r.backupWaitLimitLocked(grace)
		if limit.Before(now) {
			limit = now
		}
		until := limit.Add(backupStopDrainWait)
		// Anchor the urgent stop to the first poll. Keep backupStopAt
		// for the ordinary path if a different job starts during the wait.
		if strings.HasPrefix(r.state.LastError, RebootStoppingBackupReason) && !r.state.BackupWaitUntil.IsZero() {
			until = r.state.BackupWaitUntil
		}
		if seedUntil.Before(until) {
			until = seedUntil
		}
		if now.Before(until) {
			r.backupDelayed = true
			r.state.WaitingForBackup = true
			r.state.BackupWaitUntil = until
			r.state.LastError = RebootStoppingBackupReason + ": waiting for seed publication"
			r.armBackupCheckLocked(gen, grace, min(backupStopPollInterval, until.Sub(now)))
			r.mu.Unlock()
			return false
		}

		// A shorter restart budget can expire before the publication deadline.
		// Use the polled deadline as the cutoff in that case. The broker
		// still vetoes ordinary runs and seeds with no stop or a later deadline.
		cutoff := now
		if seedUntil.After(cutoff) {
			cutoff = seedUntil
		}
		r.mu.Unlock()
		stopped := seeds.StopBackupHelperIfIdleOrExpiredSeeds(cutoff)
		r.mu.Lock()
		if r.stopped || gen != r.generation {
			r.mu.Unlock()
			return false
		}
		r.state.WaitingForBackup = false
		r.state.BackupWaitUntil = time.Time{}
		if isBackupGateStatus(r.state.LastError) {
			r.state.LastError = ""
		}
		if stopped {
			r.mu.Unlock()
			return true
		}
		// Another run won admission during the poll. Apply the ordinary policy.
		now = r.nowFn()
	}

	// A stop is already in flight: wait for the drain, bounded.
	if !r.backupStopAt.IsZero() {
		stoppedAt := r.backupStopAt
		if now.Before(stoppedAt.Add(backupStopDrainWait)) {
			r.armBackupCheckLocked(gen, grace, backupStopPollInterval)
			r.mu.Unlock()
			return false
		}
		r.mu.Unlock()
		log.Warn("restarting with a backup still running: it did not drain within the bounded wait after backup_stop",
			"waited", now.Sub(stoppedAt).String(), "bound", backupStopDrainWait.String())
		return true
	}

	if until := r.backupWaitLimitLocked(grace); now.Before(until) {
		first := !r.state.WaitingForBackup
		r.backupDelayed = true
		r.state.WaitingForBackup = true
		r.state.BackupWaitUntil = until
		r.state.LastError = fmt.Sprintf("%s: a backup is running; the restart waits for it until %s, then stops it and restarts",
			RebootWaitingForBackupReason, until.UTC().Format(time.RFC3339))
		r.armBackupCheckLocked(gen, grace, min(backupWaitRetryInterval, until.Sub(now)))
		notifyFn := r.notifyFn
		source := r.state.Source
		r.mu.Unlock()
		if first {
			log.Warn("restart waiting for a running backup to finish",
				"until", until.UTC().Format(time.RFC3339), "source", source)
			if notifyFn != nil {
				notifyFn(backupWaitTitle, fmt.Sprintf(backupWaitBody, until.Local().Format("3:04 PM")), "normal")
			}
		}
		return false
	}

	// The wait is over, or the schedule allows none: stop the backup first.
	waited := r.state.WaitingForBackup
	r.backupDelayed = true
	r.backupStopAt = now
	r.state.WaitingForBackup = false
	r.state.BackupWaitUntil = time.Time{}
	r.state.LastError = fmt.Sprintf("%s: stopping a running backup so the restart can go ahead", RebootStoppingBackupReason)
	r.armBackupCheckLocked(gen, grace, backupStopPollInterval)
	source := r.state.Source
	r.mu.Unlock()
	log.Warn("stopping a running backup so the restart can go ahead",
		"afterWaiting", waited, "drainBound", backupStopDrainWait.String(), "source", source)
	gate.StopBackupsForRestart()
	return false
}

// The optional seed gate can stop individual slices while an ordinary job
// continues under the existing policy.
type seedBackupGate interface {
	StopSeedRuns(time.Time) (until time.Time, ordinary bool)
	StopBackupHelperIfIdleOrExpiredSeeds(cutoff time.Time) bool
}

// RestartPending excludes OS patch indicators with no agent restart scheduled.
func (r *RebootManager) RestartPending() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state.RebootScheduled || r.osCountdownRunningLocked()
}
