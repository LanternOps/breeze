package main

// Cleanup of a Hyper-V checkpoint backup attempt after a failure, a stop or
// success: delete only a checkpoint this helper provably created, by GUID, on
// a context the stop cannot cancel; wait for its merge; settle the journal
// (or leave the entry to the retrier); and say exactly what was achieved.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// checkpointCleanup is what cleaning up one checkpoint attempt achieved.
type checkpointCleanup struct {
	checkpointCleanupOutcome
	// Existed: a checkpoint of ours was known (by GUID or proven by the
	// intent), so a delete was attempted.
	Existed bool
	// TypeErr: the VM's checkpoint type could not be put back.
	TypeErr error
	// Settled: nothing is left; the journal entry was removed.
	Settled bool
}

// discardFailedCreate cleans up after a create that failed: a checkpoint id
// the error carries is journaled and deleted by GUID; without one the
// intent's ownership rule decides whether a checkpoint with its name is ours.
func (r *checkpointRun) discardFailedCreate(err error) checkpointCleanup {
	slog.Warn("hyperv: backup checkpoint create failed", "vmId", r.vmID, "checkpointName", r.entry.CheckpointName, "error", err.Error())
	if inc, ok := errors.AsType[*hyperv.CheckpointCreateIncompleteError](err); ok && hyperv.ValidGUID(inc.CheckpointID) {
		r.entry.CheckpointID = strings.ToLower(inc.CheckpointID)
		r.entry.State = checkpointStateLive
		// No LeafPaths: an unconfirmed create's live paths may still be
		// the VM's own disks, which the merge check would wait on forever.
		if jerr := journalPut(r.entry); jerr != nil {
			slog.Warn("hyperv: could not journal a backup checkpoint's id", "vmId", r.vmID, "checkpointId", r.entry.CheckpointID, "error", jerr.Error())
		}
	}
	return r.cleanupAttempt(true, errors.Is(err, hyperv.ErrCheckpointCreateOutcomeUnknown))
}

// errCheckpointCreateUnsettled is the cleanup failure of a create whose
// outcome Hyper-V did not report and whose checkpoint is not found yet: it may
// still appear, so the intent is kept for the retrier.
var errCheckpointCreateUnsettled = errors.New("the checkpoint's creation did not finish reporting; the agent checks again")

// cleanup deletes the attempt's checkpoint by GUID (finding it by the
// intent's ownership rule when no GUID is known), puts the VM's checkpoint
// type back when restoreType and the entry carries one, and waits for the
// merge, all on a context the run's stop cannot cancel. Settled removes the
// journal entry; anything left keeps it and starts the retrier.
func (r *checkpointRun) cleanup(restoreType bool) checkpointCleanup {
	return r.cleanupAttempt(restoreType, false)
}

// cleanupAttempt is cleanup; createUnknown says the create's outcome was not
// reported, so a checkpoint not found by the intent may still appear and is
// not treated as never created.
func (r *checkpointRun) cleanupAttempt(restoreType, createUnknown bool) checkpointCleanup {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.ctx), hypervCheckpointMergeWait+hypervCheckpointCleanupTimeout)
	defer cancel()
	e := r.entry
	out := checkpointCleanup{checkpointCleanupOutcome: checkpointCleanupOutcome{CheckpointName: e.CheckpointName}}

	if e.CheckpointID == "" {
		c, err := findOwnedCheckpoint(ctx, e.VMID, e.CheckpointName)
		switch {
		case err != nil:
			out.DeleteErr = err
		case c.Count == 0 && createUnknown:
			slog.Warn("hyperv: a backup checkpoint whose creation did not finish reporting is not found yet; keeping its intent", "vmId", e.VMID, "checkpointName", e.CheckpointName)
			out.DeleteErr = errCheckpointCreateUnsettled
		case c.Count == 0:
			// Never created.
		default:
			if owned, why := checkpointOwnedByIntent(e, c); owned {
				e.CheckpointID = strings.ToLower(c.CheckpointID)
			} else {
				slog.Warn("hyperv: left a checkpoint that is not provably this helper's", "vmId", e.VMID, "checkpointName", e.CheckpointName, "reason", why)
				out.DeleteErr = fmt.Errorf("a checkpoint with its name exists but is not provably this helper's: %s", why)
				out.NotProvable = true
			}
		}
	}
	if e.CheckpointID != "" {
		out.Existed = true
		e.State = checkpointStateMerging
		if err := journalPut(e); err != nil {
			slog.Warn("hyperv: could not journal a backup checkpoint as merging", "vmId", e.VMID, "error", err.Error())
		}
		if _, err := deleteJournaledCheckpoint(ctx, e); err != nil {
			if notOurs, ok := errors.AsType[*hyperv.CheckpointNotOursError](err); ok {
				// The checkpoint with the id does not match the entry: the
				// not-provable outcome; no retry can delete it.
				slog.Warn("hyperv: left a checkpoint that is not provably this helper's", "vmId", e.VMID, "checkpointId", e.CheckpointID, "reason", notOurs.Reason())
				out.DeleteErr = fmt.Errorf("the checkpoint with its id is not provably this helper's: %s", notOurs.Reason())
				out.NotProvable = true
			} else {
				slog.Warn("hyperv: could not delete a backup checkpoint", "vmId", e.VMID, "checkpointId", e.CheckpointID, "error", err.Error())
				out.DeleteErr = err
			}
		} else {
			out.Deleted = true
		}
	}
	if restoreType && e.OriginalCheckpointType != "" {
		if _, err := restoreCheckpointType(ctx, e.VMID, e.OriginalCheckpointType); err != nil {
			slog.Warn("hyperv: could not restore a VM's checkpoint type", "vmId", e.VMID, "checkpointType", e.OriginalCheckpointType, "error", err.Error())
			out.TypeErr = err
		} else {
			e.OriginalCheckpointType = ""
		}
	}
	switch {
	case out.DeleteErr != nil:
	case !out.Existed:
		out.Deleted, out.Merged = true, true // nothing was created
	default:
		if err := waitForCheckpointMerge(ctx, e); err != nil {
			slog.Warn("hyperv: backup checkpoint merge not confirmed over", "vmId", e.VMID, "error", err.Error())
			out.MergeErr = err
		} else {
			out.Merged = true
		}
	}

	out.Settled = out.DeleteErr == nil && out.Merged && out.TypeErr == nil
	if out.Settled {
		if err := journalRemove(e.VMID); err != nil {
			slog.Warn("hyperv: could not remove a settled backup checkpoint's journal entry", "vmId", e.VMID, "error", err.Error())
			out.Settled = false
		}
	} else if err := journalPut(e); err != nil {
		slog.Warn("hyperv: could not journal a backup checkpoint left for a retry", "vmId", e.VMID, "error", err.Error())
	}
	// A checkpoint that is not provably ours can never be deleted by a retry;
	// the retrier runs for it only when the type restore is also left.
	if !out.Settled && (!out.NotProvable || out.TypeErr != nil) {
		checkpointCleanupRetries.start(context.Background(), e.VMID)
	}
	r.entry = e
	return out
}

// checkpointNotDeletedNotice is the sentence for a cleanup whose checkpoint
// is left: deleted by a retry, or (not provably ours) by the customer.
func checkpointNotDeletedNotice(o checkpointCleanupOutcome) string {
	format := checkpointNotDeleted
	if o.NotProvable {
		format = checkpointLeftInPlace
	}
	return fmt.Sprintf(format, o.CheckpointName, firstMeaningfulLine(o.DeleteErr.Error()))
}

// appendCheckpointCleanupNotice adds what a failure's cleanup left undone.
func appendCheckpointCleanupNotice(msg string, cl checkpointCleanup) string {
	if cl.DeleteErr != nil {
		msg = appendHypervNotice(msg, checkpointNotDeletedNotice(cl.checkpointCleanupOutcome))
	}
	return appendTypeRestoreNotice(msg, cl)
}

// appendTypeRestoreNotice adds that the VM's checkpoint type could not be put
// back, when it could not.
func appendTypeRestoreNotice(msg string, cl checkpointCleanup) string {
	if cl.TypeErr == nil {
		return msg
	}
	return appendHypervNotice(msg, fmt.Sprintf("The checkpoint type of the VM could not be put back (%s); the agent retries.", firstMeaningfulLine(cl.TypeErr.Error())))
}

// appendPartialUploadNotice adds that the uploaded objects could not be
// removed, when uploadErr says so.
func appendPartialUploadNotice(msg string, uploadErr error) string {
	if uploadErr == nil {
		return msg
	}
	return appendHypervNotice(msg, fmt.Sprintf("The partial upload could not be removed (%s).", firstMeaningfulLine(uploadErr.Error())))
}

// stoppedMessage is a stop's failure, stating what the cleanup achieved.
// uploadErr is the removal of the uploaded objects' failure (nil when they
// were removed or none were uploaded).
func (r *checkpointRun) stoppedMessage(cl checkpointCleanup, uploadErr error) string {
	base := fmt.Sprintf(checkpointStoppedFormat, r.p.VMName)
	removed := uploadErr == nil
	var msg string
	switch {
	case cl.DeleteErr != nil && cl.NotProvable && removed:
		msg = base + fmt.Sprintf(". The partial upload was removed, but the backup checkpoint %q was left in place (%s). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone.",
			cl.CheckpointName, firstMeaningfulLine(cl.DeleteErr.Error()))
	case cl.DeleteErr != nil && removed:
		msg = base + fmt.Sprintf(". The partial upload was removed, but the backup checkpoint %q could not be deleted (%s); the agent retries, and you can also delete it in Hyper-V Manager.",
			cl.CheckpointName, firstMeaningfulLine(cl.DeleteErr.Error()))
	case cl.DeleteErr != nil:
		msg = base + ". " + checkpointNotDeletedNotice(cl.checkpointCleanupOutcome)
	case !cl.Existed:
		msg = base + " before a checkpoint was taken"
	case cl.Merged:
		msg = base + ". The backup checkpoint was deleted and its changes merged back into the VM's disks."
		if removed {
			msg = base + ". The backup checkpoint was deleted and its changes merged back into the VM's disks, and the partial upload was removed."
		}
	default:
		merge := "Hyper-V is still merging its changes back into the VM's disks."
		if why, ok := cl.mergeUnconfirmed(); ok {
			merge = fmt.Sprintf("the end of the merge could not be confirmed (%s); the agent keeps checking.", why)
		}
		msg = base + ". The backup checkpoint was deleted; " + merge
		if removed {
			msg = base + ". The backup checkpoint was deleted and the partial upload was removed; " + merge
		}
	}
	return appendTypeRestoreNotice(appendPartialUploadNotice(msg, uploadErr), cl)
}

// failAfterCreate ends a run that has a checkpoint: stop the guard, delete
// the checkpoint and wait for its merge, remove what was uploaded, then fail
// with the guard's message, the stop's, or err's, each stating what the
// cleanup achieved.
func (r *checkpointRun) failAfterCreate(err error) backupipc.BackupCommandResult {
	var low *checkpointVolumeLowError
	var unreadable *checkpointVolumeUnreadableError
	if r.stopGuard != nil {
		r.stopGuard()
		cause := context.Cause(r.guardCtx)
		low, _ = errors.AsType[*checkpointVolumeLowError](cause)
		unreadable, _ = errors.AsType[*checkpointVolumeUnreadableError](cause)
	}
	stopped := r.ctx.Err() != nil
	if low != nil || unreadable != nil || stopped {
		slog.Warn("hyperv: checkpoint backup stopped", "vm", r.p.VMName, "error", err.Error())
	}
	cl := r.cleanup(false)
	uploadErr := removeHypervSnapshotObjects(r.provider, r.snapshotID)
	switch {
	case low != nil:
		return fail(appendPartialUploadNotice(checkpointVolumeLowMessage(low, cl.checkpointCleanupOutcome), uploadErr))
	case unreadable != nil:
		return fail(appendPartialUploadNotice(checkpointVolumeUnreadableMessage(unreadable, cl.checkpointCleanupOutcome), uploadErr))
	case stopped:
		return fail(r.stoppedMessage(cl, uploadErr))
	default:
		return fail(appendPartialUploadNotice(appendCheckpointCleanupNotice(err.Error(), cl), uploadErr))
	}
}
