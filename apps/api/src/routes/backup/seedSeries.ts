import { and, eq, getTableColumns, inArray, isNotNull, isNull } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { db, withDbTransaction } from '../../db';
import { backupJobs, backupSeedSeries, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../../db/schema';
import { removeQueuedBackupDispatch } from '../../jobs/backupEnqueue';
import { zValidator } from '../../lib/validation';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  checkpointBytes, filesCoveredOnly, privateBase, checkpointReadError, findSeedSeries, listOpenSeedSeries, prepareOutstanding, seedSeriesView,
} from '../../services/backupSeedReads';
import { queueBackupStopCommand } from '../../services/commandQueue';
import { PERMISSIONS } from '../../services/permissions';
import { normalizeSiteAllowlist } from '../../services/siteAllowlist';
import { resolveScopedOrgId } from './helpers';

export const seedSeriesRoutes = new Hono();
const idSchema = z.object({ id: z.string().uuid() });

type Series = typeof backupSeedSeries.$inferSelect;

seedSeriesRoutes.get('/seed-series',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', z.object({ deviceId: z.string().uuid() })),
  async c => {
    const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
    const { deviceId } = c.req.valid('query');
    const allowedSiteIds = normalizeSiteAllowlist(c.get('permissions')?.allowedSiteIds);
    const data = await listOpenSeedSeries({ orgId, allowedSiteIds }, deviceId);
    if (!data) return c.json({ error: 'Device not found or access denied' }, 403);
    return c.json({ data });
  },
);

async function scopedSeries(c: Context) {
  const allowedSiteIds = normalizeSiteAllowlist(c.get('permissions')?.allowedSiteIds);
  const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
  const series = await findSeedSeries({ orgId, allowedSiteIds }, c.req.param('id')!);
  if (!series) return c.json({ error: 'Series not found' }, 404);
  return series;
}

seedSeriesRoutes.post('/seed-series/:id/pause',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(), zValidator('param', idSchema), async c => changeHold(c, 'pause', await scopedSeries(c)),
);
seedSeriesRoutes.post('/seed-series/:id/resume',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(), zValidator('param', idSchema), async c => changeHold(c, 'resume', await scopedSeries(c)),
);

async function changeHold(c: Context, action: 'pause' | 'resume', series: Series | Response) {
  if (series instanceof Response) return series;
  const { id, orgId, deviceId, hold } = series;
  const pause = action === 'pause';
  const [row] = await db.update(backupSeedSeries).set({
    hold: pause ? 'paused' : null, holdReason: pause ? 'operator' : null, updatedAt: new Date(),
    ...(!pause && (hold === 'stalled' || series.stalledSince) ? { stalledSince: null, windowSecondsSinceAdvance: 0, reconcileAttempts: 0 } : {}),
  }).where(and(
    eq(backupSeedSeries.id, id), eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.deviceId, deviceId),
    isNull(backupSeedSeries.closedAt),
    hold === null ? isNull(backupSeedSeries.hold) : eq(backupSeedSeries.hold, hold),
    pause ? undefined : inArray(backupSeedSeries.hold, ['paused', 'stalled', 'unsupported_destination']),
  )).returning({ ...getTableColumns(backupSeedSeries), filesCoveredOnly, checkpointBytes, privateBase });
  if (!row) return c.json({ error: 'Series cannot be changed in its current state' }, 409);

  let jobId: string | undefined;
  let stopQueued = false;
  if (pause) {
    // The ordinal distinguishes a dispatched slice from a queued continuation.
    const [job] = await db.select({
      id: backupJobs.id, status: backupJobs.status, catchUpUntil: backupJobs.catchUpUntil,
    }).from(backupJobs).where(and(
      eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), eq(backupJobs.seedSeriesId, id),
      inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES), isNotNull(backupJobs.seedOrdinal),
    )).limit(1);
    // As in job cancel, never signal a pending dispatch that was removed or
    // is waiting for its device. Leave publication open for an in-flight slice.
    let removed = false;
    if (job?.status === 'pending') {
      try {
        removed = await removeQueuedBackupDispatch(job.id);
      } catch (err) {
        console.warn('[BackupSeed] Could not remove queued dispatch', { jobId: job.id, err });
      }
    }
    if (job && removed) {
      // No worker remains to settle this pending job after queue removal.
      const now = new Date();
      await db.update(backupJobs).set({
        status: 'cancelled', completedAt: now, updatedAt: now, errorLog: 'Series paused by user',
      }).where(and(
        eq(backupJobs.id, job.id), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId),
        eq(backupJobs.seedSeriesId, id), eq(backupJobs.status, 'pending'),
      ));
    } else if (job && (job.status !== 'pending' || job.catchUpUntil == null)) {
      jobId = job.id;
      try {
        const result = await withDbTransaction(() => queueBackupStopCommand(deviceId, {
          userId: c.get('auth').user.id, jobId: job.id,
        }));
        stopQueued = !result.error;
      } catch (err) {
        console.warn('[BackupSeed] Could not deliver stop', { jobId, err });
      }
    }
  }
  writeRouteAudit(c, {
    orgId, action: pause ? 'backup.seed.pause' : 'backup.seed.resume',
    resourceType: 'backup_seed_series', resourceId: id, details: { deviceId, jobId, stopQueued },
  });
  return c.json({
    data: seedSeriesView(row),
    ...(jobId && !stopQueued ? { warning: 'Series paused but the running slice could not be stopped.' } : {}),
  });
}

// Registered OUTSIDE the auth middleware. Authorization and provider resolution
// run inside the request transaction. Only after it commits do we fetch bytes,
// so even a multi-GB manifest never pins a connection during the download.
const reads = new WeakMap<Context, { fallback: Response; read: () => Promise<Response> }>();
function deferOutstanding(c: Context, read: () => Promise<Response>) {
  const fallback = c.json({ error: 'Checkpoint reader unavailable' }, 503);
  reads.set(c, { fallback, read });
  return fallback;
}

export const finishOutstandingRead: MiddlewareHandler = async (c, next) => {
  await next();
  const pending = reads.get(c);
  // Never replace an error produced by authorization or by the transaction.
  if (!pending || c.error || c.res.body !== pending.fallback.body) return;
  try {
    c.res = await pending.read();
  } catch (err) {
    const failure = checkpointReadError(err);
    if (failure.status === 429) c.header('Retry-After', String(failure.retryAfter));
    c.res = c.json({ error: failure.error }, failure.status);
  }
};

seedSeriesRoutes.get('/seed-series/:id/outstanding',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idSchema),
  async c => {
    const series = await scopedSeries(c);
    if (series instanceof Response) return series;
    const read = await prepareOutstanding(series, c.get('auth').user.id, { includePendingRoots: true });
    if (typeof read !== 'function') return c.json(read, 409);
    return deferOutstanding(c, async () => c.json(await read()));
  },
);
