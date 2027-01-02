/**
 * Cancel one backup job: the write behind `POST /backup/jobs/:id/cancel` and
 * `POST /backup/jobs/bulk` (#7947 W8a), so the row route and the bulk route
 * apply the same checks and the same effects.
 *
 * Two steps, because what leaves for the queue and the device cannot be rolled
 * back (#14784):
 *   1. `cancelBackupJob` checks and writes, inside a DB access context that
 *      carries the caller's own scope. The caller has already resolved the one
 *      organization the request acts in.
 *   2. `stopCancelledBackupJob` takes the dispatch off the queue, tells the
 *      device to stop and audits. Call it only after the transaction of step 1
 *      has committed.
 *
 * Every check reads the job and its device as they are now, never a stored
 * snapshot: the job must belong to `orgId`, and a caller limited to some sites
 * must reach the site the device is in today.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, devices } from '../db/schema';
import { removeQueuedBackupDispatch } from '../jobs/backupEnqueue';
import type { RouteAuditInput } from './auditEvents';
import { clearBackupWriterPhase } from './backupWriterPhase';
import { queueBackupStopCommand } from './commandQueue';
import { canAccessSite, type UserPermissions } from './permissions';

export type BackupJobRow = typeof backupJobs.$inferSelect;

/** Why a job was not cancelled. The row route answers 404, 403 or 409; bulk skips the job with a code. */
export type BackupJobCancelRefusal = 'not_found' | 'site_denied' | 'not_cancelable';

export type BackupJobCancelResult =
  | { ok: false; reason: BackupJobCancelRefusal }
  /** The job was already cancelled: nothing was written or audited. */
  | { ok: true; alreadyCancelled: true; row: BackupJobRow }
  | {
    ok: true;
    alreadyCancelled: false;
    row: BackupJobRow;
    /** The status the cancel ended. */
    previousStatus: 'pending' | 'running';
  };

export type CancelledBackupJob = Extract<BackupJobCancelResult, { alreadyCancelled: false }>;

export interface BackupJobStopResult {
  /**
   * The job was running and the stop signal did not reach the agent: it is
   * marked cancelled, but the backup may still be running on the device.
   */
  stopSignalNotSent: boolean;
}

export const BACKUP_JOB_STOP_NOT_SENT_WARNING =
  'Job marked as cancelled but the stop signal could not be delivered to the agent. The backup may still be running on the device.';

/** Whether a caller limited to some sites reaches the device's current site in this organization. */
async function canAccessJobDeviceSite(
  orgId: string,
  deviceId: string,
  permissions: UserPermissions | undefined,
): Promise<boolean> {
  if (!permissions?.allowedSiteIds) return true;
  const [device] = await db
    .select({ siteId: devices.siteId })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);
  return typeof device?.siteId === 'string' && canAccessSite(permissions, device.siteId);
}

export async function cancelBackupJob(params: {
  orgId: string;
  jobId: string;
  permissions: UserPermissions | undefined;
  /**
   * When set, an already-cancelled job is reported as `alreadyCancelled`
   * instead of refused, so a repeated bulk request is unchanged rather than
   * skipped. The row route keeps its 409.
   */
  cancelledIsUnchanged?: boolean;
}): Promise<BackupJobCancelResult> {
  const { orgId, jobId, permissions } = params;
  const [current] = await db
    .select()
    .from(backupJobs)
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId)))
    .limit(1);

  if (!current) return { ok: false, reason: 'not_found' };
  if (!(await canAccessJobDeviceSite(orgId, current.deviceId, permissions))) {
    return { ok: false, reason: 'site_denied' };
  }

  if (current.status === 'cancelled' && params.cancelledIsUnchanged) {
    return { ok: true, alreadyCancelled: true, row: current };
  }
  if (current.status !== 'running' && current.status !== 'pending') {
    return { ok: false, reason: 'not_cancelable' };
  }

  const now = new Date();
  const [row] = await db
    .update(backupJobs)
    .set({
      status: 'cancelled',
      completedAt: now,
      updatedAt: now,
      errorLog: 'Cancelled by user',
      seedResult: clearBackupWriterPhase(),
    })
    .where(and(
      eq(backupJobs.id, jobId),
      inArray(backupJobs.status, ['pending', 'running'])
    ))
    .returning();

  if (!row) return { ok: false, reason: 'not_cancelable' };
  return { ok: true, alreadyCancelled: false, row, previousStatus: current.status };
}

/** Step 2 of a cancel, after its commit. Never throws for a queue or a device that cannot be reached. */
export async function stopCancelledBackupJob(params: {
  cancelled: CancelledBackupJob;
  userId: string | null | undefined;
  audit: (event: RouteAuditInput) => Promise<void> | void;
  /** Merged into the audit row's details (bulk: `batchId`). */
  auditDetails?: Record<string, unknown>;
}): Promise<BackupJobStopResult> {
  const { row, previousStatus } = params.cancelled;

  let dispatchRemoved = false;
  try {
    dispatchRemoved = await removeQueuedBackupDispatch(row.id);
  } catch (err) {
    console.warn(`[BackupJobs] Failed to remove queued dispatch for job ${row.id}:`, err);
  }

  // A job still waiting for its device was never sent (#11013): there is nothing
  // to stop, and a pre-queue helper would apply the stop to the whole device.
  // Read off the row the cancel itself settled, not the status before it: a
  // catch-up claim between that read and the cancel clears the window and sends the backup.
  const neverSent = previousStatus === 'pending' && row.catchUpUntil != null;
  let stopQueued = false;
  if (previousStatus === 'running' || (previousStatus === 'pending' && !dispatchRemoved && !neverSent)) {
    try {
      const { error } = await queueBackupStopCommand(row.deviceId, {
        userId: params.userId ?? undefined,
        jobId: row.id,
      });
      stopQueued = !error;
      if (error) {
        console.warn(`[BackupJobs] Failed to queue backup_stop for job ${row.id}: ${error}`);
      }
    } catch (err) {
      console.warn(`[BackupJobs] Failed to queue backup_stop for job ${row.id}:`, err);
    }
  }

  await params.audit({
    orgId: row.orgId,
    action: 'backup.job.cancel',
    resourceType: 'backup_job',
    resourceId: row.id,
    details: {
      deviceId: row.deviceId,
      dispatchRemoved,
      stopQueued,
      ...params.auditDetails,
    },
  });

  return { stopSignalNotSent: previousStatus === 'running' && !stopQueued };
}
