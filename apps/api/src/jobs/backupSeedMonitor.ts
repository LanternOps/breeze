import { createHash } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { and, eq, isNull } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { backupSeedSeries, devices } from '../db/schema';
import { createSeedContinuation } from '../services/backupJobCreation';
import { settlePendingSeedSnapshot } from '../services/backupSeedPromotion';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { getEventBus } from '../services/eventBus';
import { releaseHeldSeedBreaches, seedGraceDays } from './backupSlaWorker';
import { getBullMQConnection, getRedisConnection } from '../services/redis';
import { enqueueBackupDispatch } from './backupEnqueue';
import { attachWorkerObservability } from './workerObservability';

const QUEUE = 'backup-seed-monitor';
const INTERVAL = 5 * 60_000;
let queue: Queue | undefined;
let worker: Worker | undefined;

export async function processSeedMonitor() {
  const selections = await withSystemDbAccessContext(() => db.select({
    id: backupSeedSeries.id, orgId: backupSeedSeries.orgId, configId: backupSeedSeries.configId,
    deviceId: backupSeedSeries.deviceId, backupMode: backupSeedSeries.backupMode,
    featureLinkId: backupSeedSeries.featureLinkId, pendingSnapshotDbId: backupSeedSeries.pendingSnapshotDbId,
    backupVersion: devices.backupVersion,
  }).from(backupSeedSeries).innerJoin(devices, and(
    eq(devices.id, backupSeedSeries.deviceId), eq(devices.orgId, backupSeedSeries.orgId),
  )).where(and(isNull(backupSeedSeries.closedAt), notParkedDeviceCondition())));

  for (const selection of selections) {
    try {
      // Even disabled, paused and offline series may have a committed decision.
      if (selection.pendingSnapshotDbId) {
        await settlePendingSeedSnapshot(selection.id, selection.pendingSnapshotDbId);
      }
      const job = await withSystemDbAccessContext(() =>
        createSeedContinuation(selection, new Date(), checkSeedAlerts));
      // Publish only after commit. BullMQ deduplicates the same dispatch id
      // when the previous pass crashed between commit and enqueue acknowledgement.
      if (job) await withSystemDbAccessContext(() =>
        enqueueBackupDispatch(job.id, job.configId, job.orgId, job.deviceId));
    } catch (error) {
      console.error('[BackupSeedMonitor] Series deferred', {seriesId: selection.id, error});
    }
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

type AlertSeries = typeof backupSeedSeries.$inferSelect & { siteId?: string | null };
const DAY_MS = 86_400_000;

// One logical event per (series, condition), including after a resume. A stable
// UUID survives a Redis reset or a crash between delivery and marking. The
// monitor holds the series row lock through publication, so concurrent passes
// cannot both observe an absent marker. Refresh while active and let markers
// for closed series expire without an extra cleanup job.
async function publishSeedAlert(
  series: AlertSeries, type: 'backup.seed_stalled' | 'backup.seed_overdue', reason?: string | null,
) {
  const digest = createHash('sha256').update(`${type}:${series.id}`).digest('hex');
  const eventId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  const redis = getRedisConnection();
  const marker = `backup:seed:published:${eventId}`;
  const lifetime = 366 * 86_400;
  if (await redis.expire(marker, lifetime)) return;
  await getEventBus().publish(type, series.orgId, {
    seriesId: series.id, configId: series.configId, deviceId: series.deviceId, ...(reason ? { reason } : {}),
  }, 'backup-seed-monitor', { priority: 'high', eventId, siteId: series.siteId });
  await redis.set(marker, '1', 'EX', lifetime);
}

// Invoked under the selection and series locks, before the due decision. Grace
// runs on wall time from opening, including during pauses and offline periods.
export async function checkSeedAlerts(series: AlertSeries, now: Date, countWindow: boolean): Promise<void> {
  if (series.closedAt) return;
  const active = !series.hold || series.hold === 'waiting_for_window';
  const seconds = series.windowSecondsSinceAdvance + (active && countWindow ? INTERVAL / 1000 : 0);
  const reason = series.reconcileAttempts >= 3 ? 'not_converging'
    : seconds >= 72 * 3600 ? 'no_promotion_72h' : null;
  if (active && (countWindow || reason)) {
    await db.update(backupSeedSeries).set({
      windowSecondsSinceAdvance: seconds, updatedAt: now,
      ...(reason ? { hold: 'stalled', holdReason: reason, stalledSince: now } : {}),
    }).where(and(eq(backupSeedSeries.id, series.id), eq(backupSeedSeries.orgId, series.orgId),
      isNull(backupSeedSeries.closedAt), eq(backupSeedSeries.epoch, series.epoch)));
  }

  const stalled = series.hold === 'stalled' || (active && reason !== null);
  const age = now.getTime() - series.openedAt.getTime();
  const overdue = age >= DAY_MS && age >= DAY_MS * await seedGraceDays(series.orgId, series.deviceId);
  if (stalled) await publishSeedAlert(series, 'backup.seed_stalled', series.hold === 'stalled' ? series.holdReason : reason);
  if (overdue) await publishSeedAlert(series, 'backup.seed_overdue');
  // Retry the release even after publication: another transaction may have
  // inserted a held breach concurrently, or the previous release rolled back.
  if (stalled || overdue) await releaseHeldSeedBreaches(series.orgId, series.deviceId);
}
