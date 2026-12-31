/**
 * POST /backup/jobs/bulk (#7947 W8a): cancel many backup jobs in one request.
 *
 * Request-level checks run in the row route's order (POST /jobs/:id/cancel,
 * routes/backup/jobs.ts), each answered before anything is read or written:
 * scope, devices.execute and MFA (checked once for the batch), one resolved
 * organization (`?orgId=` or the caller's own), then the body (schema and the
 * BACKUP_JOB_BULK_MAX cap). After that the answer is 200 with one outcome per
 * job.
 *
 * Each job then goes through the row route's own cancel
 * (services/backupJobCancel.ts) in its own short transaction under the
 * caller's scope (runBulkItems), so the org check, the site check against the
 * device's current site and the status checks are the row route's. A job the
 * caller cannot see is NOT_FOUND, whether it is missing or another
 * organization's. The route runs with no ambient request transaction
 * (middleware/selfManagedDbContextRoutes.ts): every job's transaction commits
 * on its own, and a batch of 200 never holds one pooled connection open while
 * stop commands are sent.
 *
 * Audit: the row route's `backup.job.cancel`, one per cancelled job, with the
 * request's `details.batchId`. `runBulkItems`' onItemCommitted sends the stop
 * (#14784) and writes the audit right after the job's transaction commits,
 * before the next job starts (#14729): a request that
 * stops partway leaves an audit row for every job it already cancelled, and a
 * refused or failed job, including one whose commit fails, writes none.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { BACKUP_JOB_BULK_MAX } from '@breeze/shared';
import type { BackupJobBulkCode, BulkItemsResult } from '@breeze/shared/types';
import { BulkItemRefusal, runBulkItems } from '../../lib/bulkOps';
import { formatZodError } from '../../lib/validation';
import {
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../../middleware/auth';
import { writeRouteAuditAsync } from '../../services/auditEvents';
import { cancelBackupJob, stopCancelledBackupJob, type BackupJobCancelRefusal, type CancelledBackupJob } from '../../services/backupJobCancel';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { resolveScopedOrgId } from './helpers';

export type BackupJobBulkResult = BulkItemsResult<string, BackupJobBulkCode>;

export const backupJobBulkSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('cancel'),
    ids: z.array(z.string().uuid())
      .min(1)
      .max(BACKUP_JOB_BULK_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'ids must be unique' }),
  }),
]);

const REFUSAL_CODE: Record<BackupJobCancelRefusal, BackupJobBulkCode> = {
  not_found: 'NOT_FOUND',
  site_denied: 'SITE_DENIED',
  not_cancelable: 'NOT_CANCELABLE',
};

export const jobsBulkRoutes = new Hono();

jobsBulkRoutes.post(
  '/jobs/bulk',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      raw = undefined;
    }
    const parsed = backupJobBulkSchema.safeParse(raw);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);

    const permissions = c.get('permissions') as UserPermissions | undefined;
    const cancelledJobs = new Map<string, CancelledBackupJob>();
    const stopNotSent = new Set<string>();
    const result: BackupJobBulkResult = await runBulkItems<string, BackupJobBulkCode>(
      dbAccessContextFromAuth(auth),
      parsed.data.ids,
      (jobId) => jobId,
      async (jobId) => {
        const outcome = await cancelBackupJob({
          orgId,
          jobId,
          permissions,
          cancelledIsUnchanged: true,
        });
        if (!outcome.ok) throw new BulkItemRefusal<BackupJobBulkCode>(REFUSAL_CODE[outcome.reason]);
        if (outcome.alreadyCancelled) return { outcome: 'unchanged' };
        cancelledJobs.set(jobId, outcome);
        return { outcome: 'succeeded' };
      },
      {
        // #14784: the device is told to stop only once its cancel is committed.
        onItemCommitted: async (jobId, itemResult, batchId) => {
          const cancelled = cancelledJobs.get(jobId);
          cancelledJobs.delete(jobId);
          if (!cancelled || itemResult.outcome !== 'succeeded') return;
          const { stopSignalNotSent } = await stopCancelledBackupJob({
            cancelled,
            userId: auth.user?.id,
            audit: (event) => writeRouteAuditAsync(c, event),
            auditDetails: { batchId },
          });
          if (stopSignalNotSent) stopNotSent.add(jobId);
        },
      },
    );
    for (const item of result.results) {
      if (stopNotSent.has(item.id)) item.code = 'STOP_SIGNAL_NOT_SENT';
    }
    return c.json(result);
  },
);
