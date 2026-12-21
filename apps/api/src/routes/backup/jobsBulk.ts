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
import { writeRouteAudit } from '../../services/auditEvents';
import { cancelBackupJob, type BackupJobCancelRefusal } from '../../services/backupJobCancel';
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
    const result: BackupJobBulkResult = await runBulkItems<string, BackupJobBulkCode>(
      dbAccessContextFromAuth(auth),
      parsed.data.ids,
      (jobId) => jobId,
      async (jobId, batchId) => {
        const outcome = await cancelBackupJob({
          orgId,
          jobId,
          permissions,
          userId: auth.user?.id,
          audit: (event) => writeRouteAudit(c, event),
          cancelledIsUnchanged: true,
          auditDetails: { batchId },
        });
        if (!outcome.ok) throw new BulkItemRefusal<BackupJobBulkCode>(REFUSAL_CODE[outcome.reason]);
        if (outcome.alreadyCancelled) return { outcome: 'unchanged' };
        return outcome.stopSignalNotSent
          ? { outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' }
          : { outcome: 'succeeded' };
      },
    );
    return c.json(result);
  },
);
