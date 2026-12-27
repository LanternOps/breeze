import { protectedBaseQuery } from '../services/backupSeedProtection';
import { createHash, randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { backupSeedSeries, devices } from '../db/schema';
import { createSeedContinuation } from '../services/backupJobCreation';
import { settlePendingSeedSnapshot } from '../services/backupSeedPromotion';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { captureException } from '../services/sentry';
import { getEventBus } from '../services/eventBus';
import { deliverClosedSeedBreaches, releaseHeldSeedBreaches, seedGraceDays } from './backupSlaWorker';
import { getBullMQConnection, getRedisConnection } from '../services/redis';
import { enqueueBackupDispatch } from './backupEnqueue';
import { attachWorkerObservability } from './workerObservability';

const QUEUE = 'backup-seed-monitor';
const INTERVAL = 5 * 60_000;
let queue: Queue | undefined;
let worker: Worker | undefined;

export async function processSeedMonitor(seriesId?: string) {
  const selections = await withSystemDbAccessContext(() => db.select({
    id: backupSeedSeries.id, orgId: backupSeedSeries.orgId, configId: backupSeedSeries.configId,
    deviceId: backupSeedSeries.deviceId, backupMode: backupSeedSeries.backupMode,
    featureLinkId: backupSeedSeries.featureLinkId, pendingSnapshotDbId: backupSeedSeries.pendingSnapshotDbId,
    backupVersion: devices.backupVersion,
  }).from(backupSeedSeries).innerJoin(devices, and(
    eq(devices.id, backupSeedSeries.deviceId), eq(devices.orgId, backupSeedSeries.orgId),
  )).where(and(isNull(backupSeedSeries.closedAt), notParkedDeviceCondition(),
    seriesId ? eq(backupSeedSeries.id, seriesId) : undefined)));

  for (const selection of selections) {
    try {
      // Even disabled, paused and offline series may have a committed decision.
      if (selection.pendingSnapshotDbId) {
        await settlePendingSeedSnapshot(selection.id, selection.pendingSnapshotDbId, 'monitor');
      }
      let deliver: (() => Promise<void>) | undefined;
      const job = await withSystemDbAccessContext(() =>
        createSeedContinuation(selection, new Date(), async (series, now, countWindow) => {
          deliver = await checkSeedAlerts(series, now, countWindow);
        }));
      // Publish only after commit. BullMQ deduplicates the same dispatch id
      // when the previous pass crashed between commit and enqueue acknowledgement.
      try {
        if (job) await enqueueBackupDispatch(job.id, job.configId, job.orgId, job.deviceId, undefined, {
          seedSeriesId: selection.id,
        });
      } finally {
        await deliver?.();
      }
    } catch (error) {
      captureException(error, undefined, {seriesId: selection.id});
      console.error('[BackupSeedMonitor] Could not finish checking this seed. Breeze will retry on the next five-minute check.', {seriesId: selection.id, error});
    }
  }
  if (!seriesId) {
    await deliverClosedSeedBreaches();
    await requestMissingSeriesIndexes();
  }
}

// Ordinary backups can finish a series outside slice promotion. Pick up
// their missing full indexes, and recover a missed post-commit enqueue.
// The queue reuses a live job for the same snapshot. Failed builds keep
// their own retry policy.
async function requestMissingSeriesIndexes() {
  const missing = await withSystemDbAccessContext(() => db.execute<{id: string}>(sql`
    select s.id from backup_seed_series series
    join backup_snapshots s on s.id = series.base_snapshot_db_id
      and s.org_id = series.org_id and s.device_id = series.device_id and s.config_id = series.config_id
      and s.storage_identity = series.storage_identity
    where series.closed_at > now() - interval '7 days' and series.close_reason = 'selection_complete'
      and s.integrity_status = 'attested' and s.seed_dropped_at is null
      and s.coverage_kind is distinct from 'seed_checkpoint' and s.file_index_status in ('none', 'agent')
    order by series.closed_at limit 100
  `));
  if (!missing.length) return;
  const {enqueueSnapshotFileIndexHydration} = await import('./backupSnapshotFileIndexWorker');
  for (const snapshot of missing) {
    await enqueueSnapshotFileIndexHydration(snapshot.id, 'result_brokered_read');
  }
}

export async function initializeBackupSeedMonitor() {
  const connection = getBullMQConnection();
  queue = new Queue(QUEUE, {connection});
  worker = new Worker(QUEUE, async () => processSeedMonitor(), {connection, concurrency: 1});
  attachWorkerObservability(worker, 'backupSeedMonitor');
  await queue.upsertJobScheduler('seed-monitor', {every: INTERVAL}, {
    name: 'seed-monitor', data: {}, opts: {removeOnComplete: 10, removeOnFail: 20},
  });
}

export async function closeBackupSeedMonitor() {
  await worker?.close();
  await queue?.close();
  worker = undefined;
  queue = undefined;
}

type AlertSeries = typeof backupSeedSeries.$inferSelect & { siteId?: string | null; laterSeries?: boolean };
const DAY_MS = 86_400_000;

// Overdue is per series. A new stall after resume has its own delivery id.
// A short lease coordinates replicas after the database locks are released.
async function publishSeedAlert(
  series: AlertSeries, type: 'backup.seed_stalled' | 'backup.seed_overdue', reason?: string | null, message?: string,
) {
  const episode = type === 'backup.seed_stalled' && series.stalledSince ? ':' + series.stalledSince.toISOString() : '';
  const digest = createHash('sha256').update(`${type}:${series.id}${episode}`).digest('hex');
  const eventId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  const redis = getRedisConnection();
  const marker = `backup:seed:published:${eventId}`;
  const lifetime = 366 * 86_400;
  const lease = marker + ':sending';
  const token = randomUUID();
  if (await redis.set(lease, token, 'EX', 120, 'NX') !== 'OK') return;
  try {
    if (await redis.expire(marker, lifetime)) return;
    await getEventBus().publish(type, series.orgId, {
      seriesId: series.id, configId: series.configId, deviceId: series.deviceId, ...(reason ? { reason } : {}),
      ...(series.laterSeries && type === 'backup.seed_stalled' ? {
        message: ['This backup stopped making progress in parts. Ordinary backups continue.', message].filter(Boolean).join(' '),
      } : message ? { message } : {}),
    }, 'backup-seed-monitor', { priority: 'high', eventId, siteId: series.siteId });
    await redis.set(marker, '1', 'EX', lifetime);
  } finally {
    await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end", 1, lease, token);
  }
}

// Invoked under the selection and series locks, before the due decision. Grace
// runs on wall time from opening, including during pauses and offline periods.
export async function checkSeedAlerts(series: AlertSeries, now: Date, countWindow: boolean) {
  if (series.closedAt) return;
  const active = !series.hold || series.hold === 'waiting_for_window';
  // updatedAt is also advanced by promotions and operator changes. Those
  // writes conservatively shorten the interval counted by the next pass.
  const elapsed = Math.max(0, Math.min(INTERVAL, +now - +series.updatedAt));
  const seconds = series.windowSecondsSinceAdvance + (active && countWindow ? Math.floor(elapsed / 1000) : 0);
  const reason = series.reconcileAttempts >= 3 ? 'not_converging'
    : seconds >= 72 * 3600 ? 'no_promotion_72h' : null;
  if (active && (seconds > series.windowSecondsSinceAdvance || reason)) {
    await db.update(backupSeedSeries).set({
      windowSecondsSinceAdvance: seconds, updatedAt: now,
      ...(reason ? { hold: 'stalled', holdReason: reason, stalledSince: now } : {}),
    }).where(and(eq(backupSeedSeries.id, series.id), eq(backupSeedSeries.orgId, series.orgId),
      isNull(backupSeedSeries.closedAt), eq(backupSeedSeries.epoch, series.epoch)));
  }

  const stalled = series.hold === 'stalled' || (active && reason !== null);
  const age = now.getTime() - series.openedAt.getTime();
  const overdue = age >= DAY_MS && age >= DAY_MS * await seedGraceDays(series.orgId, series.deviceId);
  if (!stalled && !overdue) return;
  const [base] = stalled ? await db.execute(protectedBaseQuery({
    orgId: sql`${series.orgId}::uuid`, deviceId: sql`${series.deviceId}::uuid`, seriesId: series.id,
  })) : [];
  const message = base
    ? `Backup progress has stalled. Breeze has kept the previous complete backup since ${series.openedAt.toISOString()}. Review the backup and resume it when ready.`
    : undefined;
  const episode = series.hold === 'stalled' ? series : {...series, stalledSince: now, holdReason: reason};
  return async () => {
    if (stalled) await publishSeedAlert(episode, 'backup.seed_stalled', episode.holdReason, message);
    if (overdue) await publishSeedAlert(series, 'backup.seed_overdue');
    // A failed SLA delivery rolls back only the breach claim.
    await withSystemDbAccessContext(() => releaseHeldSeedBreaches(series.orgId, series.deviceId));
  };
}
