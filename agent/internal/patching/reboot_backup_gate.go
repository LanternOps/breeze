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
//     ends early enough for the stop below and the OS grace, so the machine is
//     still down by the deadline. The state says it is waiting and until when;
//   - busy at that limit, or the schedule allows no deferral: it sends the
//     job-targeted backup_stop, waits at most backupStopDrainWait for the helper
//     to drain, and restarts whether or not it did.
//
// A restart the agent did not start (the user, the OS) is not gated here.
//
// Untagged, like the rest of the manager, so it tests on every platform.
package patching

import (
	"fmt"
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
	backupResumeBody  = "The backup that delayed the restart has ended. Your computer will restart shortly. Save your work now."
)

// SetBackupGate wires the backup helper in. Nil (the default) restarts without
// asking, as before #13812.
func (r *RebootManager) SetBackupGate(g BackupGate) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.backupGate = g
}

// backupWaitLimitLocked is when a restart stops waiting for a backup and stops
// it instead. Zero when the schedule allows no wait. The wait never runs past
// the deadline or the maximum deferral from the scheduled time, less the stop
// budget and the OS grace, so the machine still goes down by the deadline.
// Callers hold r.mu.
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

	r.mu.Lock()
	if r.stopped || gen != r.generation {
		r.mu.Unlock()
		return false
	}
	now := r.nowFn()
	// The circuit breaker will refuse this restart (runOSReboot): neither wait
	// for the backup nor stop it for a restart that will not happen.
	if idle || r.recentRebootsLocked(now) >= r.maxRebootsPerDay {
		// A stop that drained, or a backup that ended by itself. backupDelayed
		// stays set: the restart is announced again before it goes ahead.
		r.backupStopAt = time.Time{}
		r.state.WaitingForBackup = false
		r.state.BackupWaitUntil = time.Time{}
		r.mu.Unlock()
		return true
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
