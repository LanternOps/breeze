import { isCompleteBackup, privateSeriesQuery } from './backupSeedProtection';
import { seedResultSchema, type SeedResult } from './backupSeedResultSchema';
import { and, eq, isNotNull, isNull, lt, notInArray, sql, type SQL } from 'drizzle-orm';
import { db, runAfterDbContextCommit, withDbTransaction, withSystemDbAccessContextIsolated } from '../db';
import { backupConfigs, backupJobs, backupSnapshots, backupSeedSeries, devices, backupSnapshotAttestations, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../db/schema';
import { retryFields } from './backupSeedContinuation';
import { deferredSlice } from './backupSeedOutcome';
import { asRecord, normalizeStorageIdentity } from './backupStorageIdentity';
import { refuseAutoResult, autoDispatch, nextSkippedRetry } from './backupAutoSlice';
import { laterSeriesSql, seedSelectionLock } from './backupSeedBlock';
import { isPgUniqueViolation } from '../utils/pgErrors';

type Stamp = Pick<typeof backupJobs.$inferSelect, 'seedSeriesId' | 'seedOrdinal' | 'seedBaseEpoch' | 'seedSliceKind'>;

// A legacy result, decline or bounded failure may omit fields at ingress. A
// publish cannot. Validate against the job before deriving any terminal status.
export const seedPublishSchema = seedResultSchema.omit({
  seedFit: true,
  seedFilesCoveredOnly: true, seedBytesCoveredCumulative: true, seedDeclinedReason: true, seedCutoffAt: true, seedBytesRemaining: true,
}).required().extend({
  seedFilesCoveredOnly: seedResultSchema.shape.seedFilesCoveredOnly,
  seedBytesCoveredCumulative: seedResultSchema.shape.seedBytesCoveredCumulative,
  seedCutoffAt: seedResultSchema.shape.seedCutoffAt,
  seedBytesRemaining: seedResultSchema.shape.seedBytesRemaining,
});
export type SeedPublish = ReturnType<typeof seedPublishSchema.parse> & {warning?: string; seedTooLargeFiles?: number};

export function checkSeedResult(job: Stamp & {baseSnapshotId?: string | null}, result: SeedResult, hasSnapshot = false) {
  if (result.seedDeclinedReason && !result.seedCoverageKind) {
    if (result.seedSeriesId !== undefined && result.seedSeriesId !== job.seedSeriesId ||
        result.seedOrdinal !== undefined && result.seedOrdinal !== job.seedOrdinal ||
        result.seedBaseEpoch !== undefined && result.seedBaseEpoch !== job.seedBaseEpoch) {
      return 'seed_result_mismatch';
    }
    return null;
  }
  if (!result.seedCoverageKind) {
    if (!result.seedStopReason || result.seedSeriesId === undefined ||
        result.seedOrdinal === undefined || result.seedBaseEpoch === undefined) return 'seed_result_missing';
    if (job.seedSeriesId !== result.seedSeriesId || job.seedOrdinal !== result.seedOrdinal ||
        job.seedBaseEpoch !== result.seedBaseEpoch) return 'seed_result_mismatch';
    // A later run starts with an ordinary pinned base, before a series exists.
    const later = job.seedSeriesId === null && (job.seedSliceKind === 'seed' ||
      (!hasSnapshot && job.seedSliceKind === 'reconcile')) &&
      job.seedOrdinal === 1 && job.seedBaseEpoch === 0 && !!job.baseSnapshotId;
    if (hasSnapshot) return later && result.seedStopReason === 'base_unavailable' ? null : 'seed_result_missing';
    if ((!job.seedSeriesId && !later) || !job.seedSliceKind ||
        result.seedStopReason === 'base_unavailable' || result.seedStopReason === 'disk_full') {
      return 'seed_result_missing';
    }
    return null;
  }
  if (result.seedDeclinedReason || job.seedSeriesId !== result.seedSeriesId ||
      job.seedOrdinal !== result.seedOrdinal || job.seedBaseEpoch !== result.seedBaseEpoch) {
    return 'seed_result_mismatch';
  }
  // A deferred slice never ran, so it cannot have published.
  if (deferredSlice(result)) return 'seed_result_mismatch';
  const parsed = seedPublishSchema.safeParse(result);
  if (!parsed.success) return 'seed_result_missing';
  const {seedCaptureStartedAt, seedCaptureEndedAt, seedBytesRemaining, seedCutoffAt} = parsed.data;
  if (job.seedSliceKind === 'reconcile' && (seedCutoffAt === undefined || seedBytesRemaining === undefined)) {
    return 'seed_result_missing';
  }
  return Date.parse(seedCaptureEndedAt) < Date.parse(seedCaptureStartedAt) ? 'seed_result_mismatch' : null;
}

export function countBaseEntries(result: SeedPublish) {
  return result.seedFilesCarried + result.seedFilesReplaced +
    result.seedFilesDroppedByFilter + result.seedFilesDroppedDeleted;
}

export type SeedJob = Pick<typeof backupJobs.$inferSelect,
  'id' | 'orgId' | 'deviceId' | 'configId' | 'featureLinkId' | 'backupMode' | 'storageIdentity' |
  'baseSnapshotId' | 'seedSeriesId' | 'seedSliceKind' | 'seedOrdinal' | 'seedBaseEpoch' | 'seedResult'>;

class PublicationConflict extends Error {}

// The job is already locked by the late-result fence in the caller's DB
// context. Roll back even the new series on a lost CAS or a conflicting id.
export async function publishSeedSnapshot(
  job: SeedJob, result: SeedPublish, values: typeof backupSnapshots.$inferInsert,
  update: Record<string, unknown>, guard: SQL | undefined, reservationConstraint: string,
) {
  const {orgId, deviceId, configId, featureLinkId, backupMode, storageIdentity} = job;
  const selection = {orgId, deviceId, configId, featureLinkId, backupMode};
  const automatic = !!autoDispatch(job);
  try {
    return await withDbTransaction(async () => {
      if (!storageIdentity || !job.seedOrdinal || job.seedBaseEpoch === null) throw new PublicationConflict();
      const [device] = await db.select({version: devices.backupVersion}).from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId))).limit(1);
      if (!device) throw new PublicationConflict();
      await db.execute(seedSelectionLock(selection, device.version));

      const [base] = job.baseSnapshotId ? await db.select({
        id: backupSnapshots.id, count: backupSnapshots.fileCount,
        // A filter change clears the series floor, even if the old base is still pinned.
        floor: sql<number | null>`(SELECT s.bytes_covered FROM backup_seed_series s
          WHERE s.id = ${job.seedSeriesId} AND s.org_id = ${orgId} AND s.device_id = ${deviceId}
            AND s.epoch = ${job.seedBaseEpoch})`.mapWith(Number),
      }).from(backupSnapshots).where(and(
        eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.deviceId, deviceId),
        eq(backupSnapshots.configId, configId), eq(backupSnapshots.storageIdentity, storageIdentity),
        eq(backupSnapshots.snapshotId, job.baseSnapshotId),
      )).for('share') : [];
      if (countBaseEntries(result) !== (job.baseSnapshotId ? base?.count : 0)) {
        throw new PublicationConflict('seed_checkpoint_mismatch');
      }

      let seriesId = job.seedSeriesId;
      const checkpoint = result.seedCoverageKind === 'seed_checkpoint';
      const later = !seriesId;
      if (later && (job.seedOrdinal !== 1 || job.seedBaseEpoch !== 0 || !base)) throw new PublicationConflict();
      if (!seriesId && checkpoint) {
        const fp = (job.seedResult as { dispatch?: Record<string, unknown> } | null)?.dispatch;
        if (typeof fp?.layoutFingerprint !== 'string' || typeof fp.filterFingerprint !== 'string') {
          throw new PublicationConflict();
        }
        const [opened] = await db.insert(backupSeedSeries).values({
          ...selection, storageIdentity, phase: automatic ? 'reconciling' : 'inventorying', baseSnapshotDbId: base!.id,
          layoutFingerprint: fp.layoutFingerprint, filterFingerprint: fp.filterFingerprint,
        }).onConflictDoNothing().returning({id: backupSeedSeries.id});
        if (!opened) throw new PublicationConflict();
        seriesId = opened.id;
      }

      const metadata = { ...values.metadata as Record<string, unknown> };
      delete metadata.privateSeedCheckpoint;
      if (checkpoint && seriesId) {
        // At ordinal one the publishing job is still running. For later
        // slices and restarts the original checkpoint job is durable.
        const startingWithBase = job.seedOrdinal === 1 && !!job.baseSnapshotId;
        const [origin] = startingWithBase ? [] : await db.execute<{privateSeries: boolean}>(
          privateSeriesQuery(seriesId, orgId, deviceId));
        if (startingWithBase || origin?.privateSeries) metadata.privateSeedCheckpoint = true;
      }

      // Coverage already includes carried files. Never add the base again.
      // Older helpers may report only the slice. A first slice can start
      // from an unrelated ordinary snapshot, so only floor later ordinals.
      const covered = result.seedBytesCoveredCumulative ? result.seedBytesCovered
        : Math.max(result.seedBytesCovered, values.size ?? 0, job.seedOrdinal > 1 ? base?.floor ?? 0 : 0);
      // One statement. A missing RETURNING row from either write aborts the
      // savepoint, so a losing publish never leaves an unrooted snapshot row.
      const notice = 'This backup is large and will continue in parts. Use the previous complete backup to restore files until this one finishes.';
      const details = automatic && checkpoint
        ? {...result, warning: [notice, result.warning].filter(Boolean).join(' ')}
        : result;
      const finish = db.update(backupJobs).set({
        ...update, seedSeriesId: seriesId, seedResult: {...details, seedBytesCovered: covered},
        totalSize: covered, publishLeaseExpiresAt: null,
        ...(checkpoint ? {status: 'checkpointed' as const} : {}),
      }).where(and(eq(backupJobs.id, job.id), eq(backupJobs.orgId, orgId),
        eq(backupJobs.deviceId, deviceId), eq(backupJobs.seedOrdinal, job.seedOrdinal),
        eq(backupJobs.seedBaseEpoch, job.seedBaseEpoch), guard))
        .returning({id: backupJobs.id}).getSQL();
      const insert = db.insert(backupSnapshots).values({
        ...values, metadata, size: covered, seedSeriesId: seriesId, seedOrdinal: job.seedOrdinal, coverageKind: result.seedCoverageKind,
        captureStartedAt: new Date(result.seedCaptureStartedAt), captureEndedAt: new Date(result.seedCaptureEndedAt),
        cutoffAt: result.seedCutoffAt ? new Date(result.seedCutoffAt) : null,
        parentSnapshotId: base?.id ?? null, integrityStatus: 'unattested',
      }).returning({id: backupSnapshots.id}).getSQL();
      const pending = seriesId ? sql`
        UPDATE backup_seed_series AS s
        SET pending_snapshot_db_id = published.id, pending_since = now(), updated_at = now()
        FROM published, finished
        WHERE s.id = ${seriesId} AND s.org_id = ${orgId} AND s.device_id = ${deviceId}
          AND s.config_id = ${configId} AND s.storage_identity = ${storageIdentity}
          AND s.feature_link_id IS NOT DISTINCT FROM ${featureLinkId}
          AND s.backup_mode IS NOT DISTINCT FROM ${backupMode}
          AND s.epoch = ${job.seedBaseEpoch} AND s.next_ordinal = ${job.seedOrdinal}
          AND s.pending_snapshot_db_id IS NULL AND s.closed_at IS NULL
          AND s.base_snapshot_db_id IS NOT DISTINCT FROM ${base?.id ?? null}::uuid
        RETURNING published.id` : sql`SELECT published.id FROM published, finished`;
      const [row] = await db.execute<{id: string}>(sql`
        WITH finished AS (${finish}), published AS (${insert}) ${pending}`);
      if (!row) throw new PublicationConflict();
      const [snapshot] = await db.select().from(backupSnapshots).where(eq(backupSnapshots.id, row.id));
      if (!snapshot) throw new PublicationConflict();
      return snapshot;
    });
  } catch (err) {
    if (!(err instanceof PublicationConflict) &&
        !isPgUniqueViolation(err, 'backup_snapshots_storage_identity_snapshot_id_uq') &&
        !isPgUniqueViolation(err, reservationConstraint)) throw err;
    const failure = automatic ? refuseAutoResult(
      err instanceof PublicationConflict ? (err.message === 'seed_checkpoint_mismatch' ? 'entry_mismatch' : 'series_changed')
        : 'reservation_mismatch', result, job.id,
    ) : {errorLog: err instanceof PublicationConflict && err.message || 'seed_epoch_conflict', seedResult: result};
    await db.update(backupJobs).set({
      status: 'failed', publishLeaseExpiresAt: null, ...failure, errorCount: 1, completedAt: new Date(), updatedAt: new Date(),
    }).where(and(eq(backupJobs.id, job.id), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), guard));
    return null;
  }
}

export async function holdUnsupportedDestination(job: SeedJob) {
  if (!job.seedSeriesId || job.seedBaseEpoch === null) return;
  await db.update(backupSeedSeries).set({
    hold: 'unsupported_destination', holdReason: 'unsupported_destination', updatedAt: new Date(),
  }).where(and(eq(backupSeedSeries.id, job.seedSeriesId), eq(backupSeedSeries.orgId, job.orgId),
    eq(backupSeedSeries.deviceId, job.deviceId), eq(backupSeedSeries.epoch, job.seedBaseEpoch),
    isNull(backupSeedSeries.closedAt), isNull(backupSeedSeries.hold)));
}

export function pendingDecision(
  attestation: {status: string; attemptCount: number} | undefined,
  since: Date, now: number, maxAttempts: number,
) {
  if (attestation?.status === 'verified') return 'promote';
  if (attestation?.status === 'mismatch' || (attestation && attestation.attemptCount >= maxAttempts) ||
      now - since.getTime() >= 6 * 3600_000) return 'drop';
  return 'wait';
}

function completedSelection(now: Date) {
  return {phase: 'protected', closedAt: now, protectedAt: now, closeReason: 'selection_complete'};
}

// Deleting the policy link detaches the final part of a series before its
// check. A mismatch then ends like one inside the series: dropped for
// retention, and its job no longer a successful backup. Only the private
// parent still tells that it is part of a later series; the final part of a
// first backup, and a run that never opened a series, keep their handling.
// Runs in the verifier's transaction, under its lock on the snapshot.
export async function dropDetachedFinalPart(snapshotId: string) {
  const [dropped] = await db.update(backupSnapshots).set({seedDroppedAt: new Date()}).where(and(
    eq(backupSnapshots.id, snapshotId), eq(backupSnapshots.coverageKind, 'selection_complete'),
    isNull(backupSnapshots.seedSeriesId), isNull(backupSnapshots.seedPromotedAt), isNull(backupSnapshots.seedDroppedAt),
    sql`exists (select 1 from backup_snapshots part where part.id = ${backupSnapshots.parentSnapshotId}
      and part.org_id = ${backupSnapshots.orgId} and part.device_id = ${backupSnapshots.deviceId}
      and part.coverage_kind = 'seed_checkpoint' and part.metadata->'privateSeedCheckpoint' = 'true'::jsonb)`,
  )).returning({jobId: backupSnapshots.jobId, orgId: backupSnapshots.orgId});
  if (dropped) await db.update(backupJobs).set({
    status: 'failed', errorCount: sql`greatest(1, coalesce(${backupJobs.errorCount}, 0))`,
    updatedAt: new Date(), errorLog: 'seed_snapshot_dropped',
  }).where(and(eq(backupJobs.id, dropped.jobId), eq(backupJobs.orgId, dropped.orgId)));
}

// An ordinary job can run while a later series is on hold. The verifier
// already holds the snapshot lock. Match the entire selection, including
// legacy nulls, before releasing the previous restore point.
export async function closeSeriesForOrdinaryBackup(snapshotId: string, deviceId: string, storageIdentity: string | null) {
  if (!storageIdentity) return;
  return withSystemDbAccessContextIsolated(async () => {
    const now = new Date();
    // A bucket edit keeps the configuration id. Recheck the destination
    // under lock in case it changed while the verifier read the manifest.
    // With no series on this device there is no configuration to read.
    const target = and(eq(backupSeedSeries.deviceId, deviceId),
      sql`(${backupSeedSeries.closedAt} is null or ${backupSeedSeries.closeReason} = 'selection_changed')`);
    const [destination] = await db.select({provider: backupConfigs.provider, config: backupConfigs.providerConfig})
      .from(backupSeedSeries).innerJoin(backupConfigs, eq(backupConfigs.id, backupSeedSeries.configId))
      .where(and(target,
        sql`${backupConfigs.id} = (select config_id from backup_snapshots where id = ${snapshotId})`))
      .limit(1).for('share', {of: backupConfigs});
    if (!destination || normalizeStorageIdentity(destination.provider, asRecord(destination.config)) !== storageIdentity) return;
    await db.update(backupSeedSeries).set({
      ...completedSelection(now), updatedAt: now, baseSnapshotDbId: snapshotId, storageIdentity,
      pendingSnapshotDbId: null, pendingSince: null, hold: null, holdReason: null,
    }).where(and(target, laterSeriesSql(), sql`EXISTS (
      SELECT 1 FROM backup_snapshots s
      JOIN backup_jobs j ON j.id = s.job_id AND j.org_id = s.org_id AND j.device_id = s.device_id
        AND j.config_id = s.config_id AND j.storage_identity = s.storage_identity
      JOIN backup_snapshot_attestations a ON a.snapshot_db_id = s.id AND a.job_id = j.id
        AND a.org_id = s.org_id AND a.device_id = s.device_id AND a.storage_identity = s.storage_identity
        AND a.provider_snapshot_id = s.snapshot_id AND a.status = 'verified' AND a.verification_mode = 'server_fetched'
      WHERE s.id = ${snapshotId} AND s.coverage_kind IS NULL AND s.seed_series_id IS NULL
        AND s.seed_dropped_at IS NULL AND s.integrity_status = 'attested'
        AND j.status IN ('completed', 'completed_with_errors') AND j.completed_at >= backup_seed_series.created_at
        AND s.id IS DISTINCT FROM backup_seed_series.base_snapshot_db_id
        AND s.org_id = backup_seed_series.org_id AND s.device_id = backup_seed_series.device_id
        AND s.config_id = backup_seed_series.config_id AND s.storage_identity = ${storageIdentity}
        AND (backup_seed_series.closed_at IS NULL OR j.completed_at >= backup_seed_series.closed_at)
        AND j.feature_link_id IS NOT DISTINCT FROM backup_seed_series.feature_link_id
        AND j.backup_mode IS NOT DISTINCT FROM backup_seed_series.backup_mode
    )`));
  });
}

export function promotionFields(
  series: Pick<typeof backupSeedSeries.$inferSelect, 'reconcileAttempts' | 'reconcileRemainingBytes'> & {bytesCovered?: number | null},
  sliceKind: string, ordinal: number, result: SeedPublish, now: Date,
) {
  const closed = result.seedCoverageKind === 'selection_complete';
  const reconcile = sliceKind === 'reconcile';
  const shrank = series.reconcileRemainingBytes === null ||
    (result.seedBytesRemaining !== undefined && result.seedBytesRemaining < series.reconcileRemainingBytes);
  return {
    phase: closed ? 'protected' : reconcile || result.seedStopReason === 'inventory_exhausted'
      ? 'reconciling' : result.seedInventoryComplete ? 'seeding' : 'inventorying',
    ...(closed ? completedSelection(now) : {}),
    ...(reconcile ? {
      reconcileAttempts: shrank ? 0 : series.reconcileAttempts + 1,
      reconcileRemainingBytes: result.seedBytesRemaining,
    } : {}),
    nextOrdinal: ordinal + 1, windowSecondsSinceAdvance: 0,
    consecutiveFailures: 0, lastAdvanceAt: now, nextEligibleAt: now,
    filesInventoried: result.seedFilesInventoried, bytesInventoried: result.seedBytesInventoried,
    filesCovered: result.seedFilesCovered,
    bytesCovered: result.seedBytesCoveredCumulative ? result.seedBytesCovered
      : Math.max(series.bytesCovered ?? 0, result.seedBytesCovered),
    inventoryComplete: result.seedInventoryComplete, outstandingFiles: result.seedOutstandingFiles,
    unknownSubtrees: result.seedUnknownSubtrees, liveRoots: result.seedLiveRoots,
  };
}

// Ordinary incremental attestation permits a fallback to full. Once a
// checkpoint is the base, such a fallback would lose carried entries.
export function matchesSeedParent(ordinal: number, pinned: string | null, parent: string | null, kind?: string | null) {
  if (ordinal === 1 && kind !== 'reconcile' && parent === null) return true;
  return pinned !== null && parent === pinned;
}

// The monitor may revisit an already decided row, or one with no attestation.
// Lock the snapshot first, as finish and retention do. Recheck both pointers
// after waiting. An older verification event cannot settle a later slice.
export async function settlePendingSeedSnapshot(seriesId: string, expectedId?: string, caller?: 'monitor') {
  const { MAX_VERIFY_ATTEMPTS } = await import('./backupAttestationVerify');
  return withSystemDbAccessContextIsolated(async () => {
    const [series] = await db.select().from(backupSeedSeries).where(and(
      eq(backupSeedSeries.id, seriesId), isNull(backupSeedSeries.closedAt),
    )).limit(1);
    if (!series) return;
    // A released ordinary snapshot can still receive a verdict. A monitor
    // tick must only inspect the pointer it originally observed.
    const late = !!expectedId && expectedId !== series.pendingSnapshotDbId;
    if (late && caller === 'monitor') return;
    const id = expectedId ?? series.pendingSnapshotDbId;
    if (!id || (!late && !series.pendingSince)) return;
    const pendingSnapshot = and(
      eq(backupSnapshots.id, id), eq(backupSnapshots.seedSeriesId, seriesId),
      eq(backupSnapshots.orgId, series.orgId), eq(backupSnapshots.deviceId, series.deviceId),
      eq(backupSnapshots.configId, series.configId), eq(backupSnapshots.storageIdentity, series.storageIdentity),
      isNull(backupSnapshots.seedPromotedAt), isNull(backupSnapshots.seedDroppedAt),
    );
    // A late ordinary completion still belongs to ordinal one. If another
    // checkpoint has advanced the series, compare against the original pin.
    const ordinal = late ? 1 : series.nextOrdinal;
    const advanced = late && series.epoch > 0;
    const [row] = await db.select({
      snapshot: backupSnapshots, job: backupJobs, attestation: backupSnapshotAttestations,
      originalParent: advanced ? sql<string | null>`(
        SELECT parent.id FROM backup_snapshots parent
        WHERE parent.snapshot_id = ${backupJobs.baseSnapshotId} AND parent.storage_identity = ${series.storageIdentity}
          AND parent.org_id = ${series.orgId} AND parent.device_id = ${series.deviceId} AND parent.config_id = ${series.configId}
      )` : sql<null>`NULL`,
    }).from(backupSnapshots).innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
      .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
      .where(and(
        pendingSnapshot,
        eq(backupJobs.seedSeriesId, seriesId), eq(backupJobs.seedBaseEpoch, late ? 0 : series.epoch),
        eq(backupJobs.orgId, series.orgId), eq(backupJobs.deviceId, series.deviceId),
        eq(backupJobs.configId, series.configId), eq(backupJobs.seedOrdinal, ordinal),
        eq(backupSnapshots.seedOrdinal, ordinal),
      )).for('update', {of: backupSnapshots});
    const {job, snapshot, attestation} = row ?? {};
    const now = new Date();
    const decision = pendingDecision(attestation ?? undefined, series.pendingSince ?? now, now.getTime(), MAX_VERIFY_ATTEMPTS);
    if (decision === 'wait' || (late && !row)) return;
    // A missing job or a stale ordinal cannot promote. At expiry lock any
    // surviving snapshot before the series CAS, preserving normal lock order.
    const [orphan] = row ? [] : await db.select({
      id: backupSnapshots.id, coverageKind: backupSnapshots.coverageKind,
    }).from(backupSnapshots)
      .where(pendingSnapshot).for('update');
    const parsed = seedPublishSchema.safeParse(job?.seedResult);
    // Verification scanned coverageKind from the same stream it hashed. The
    // snapshot value compared there must still equal the saved result.
    const ordinary = snapshot?.coverageKind === null && job?.seedSliceKind === 'reconcile' &&
      (late || (series.epoch === 0 && series.nextOrdinal === 1)) &&
      (job.seedResult as {ordinaryComplete?: boolean} | null)?.ordinaryComplete === true;
    const undecided = ordinary && attestation?.status !== 'verified' && attestation?.status !== 'mismatch';
    if (late && (!ordinary || undecided)) return;
    const expectedParent = advanced ? row?.originalParent : series.baseSnapshotDbId;
    const matchesResult = ordinary
      ? snapshot.parentSnapshotId === null ? attestation?.parentProviderSnapshotId === null
        : snapshot.parentSnapshotId === expectedParent && !!job.baseSnapshotId &&
          job.baseSnapshotId === attestation?.parentProviderSnapshotId
      : parsed.success && parsed.data.seedCoverageKind === snapshot?.coverageKind &&
        parsed.data.seedOrdinal === job?.seedOrdinal && parsed.data.seedBaseEpoch === series.epoch &&
        !!attestation && matchesSeedParent(series.nextOrdinal, job.baseSnapshotId, attestation.parentProviderSnapshotId, job.seedSliceKind);
    const promote = !!job && !!snapshot && decision === 'promote' && matchesResult &&
      attestation?.verificationMode === 'server_fetched' && attestation.jobId === job.id &&
      attestation.deviceId === job.deviceId && attestation.providerSnapshotId === snapshot.snapshotId &&
      attestation.storageIdentity === series.storageIdentity && snapshot.integrityStatus === 'attested';
    const pending = series.pendingSnapshotDbId
      ? eq(backupSeedSeries.pendingSnapshotDbId, series.pendingSnapshotDbId)
      : isNull(backupSeedSeries.pendingSnapshotDbId);
    const unchanged = and(eq(backupSeedSeries.id, seriesId), eq(backupSeedSeries.epoch, series.epoch),
      pending, isNull(backupSeedSeries.closedAt));
    // As in closeSeriesForOrdinaryBackup: an ordinary run that ended `partial`
    // cannot be the next base, so it does not end the series. It stays a normal
    // restore point. Count it as a run without progress: after three the series
    // stalls and the schedule goes on with ordinary backups from the same base.
    const incomplete = ordinary && !isCompleteBackup({jobStatus: job.status});
    // Losing the job binding is not a verification verdict on an ordinary snapshot.
    if (undecided || orphan?.coverageKind === null || (incomplete && promote)) {
      // Already counted when it lost its place as the pending snapshot.
      if (late) return;
      const nextEligibleAt = await nextSkippedRetry(series, now);
      await db.update(backupSeedSeries).set({pendingSnapshotDbId: null, pendingSince: null, nextEligibleAt, updatedAt: now,
        ...(incomplete ? {reconcileAttempts: series.reconcileAttempts + 1} : {}),
      }).where(unchanged);
      return;
    }
    // A late mismatch belongs to this snapshot alone. A newer pending
    // snapshot keeps its place and its own verification deadline.
    if (!late || promote) {
      const [moved] = await db.update(backupSeedSeries).set({
        pendingSnapshotDbId: null, pendingSince: null, updatedAt: now,
        ...(promote ? {
          ...(parsed.success ? promotionFields(series, job.seedSliceKind!, job.seedOrdinal!, parsed.data, now) : {
            ...completedSelection(now), nextOrdinal: series.nextOrdinal + 1, consecutiveFailures: 0, hold: null, holdReason: null,
            lastAdvanceAt: now, nextEligibleAt: now, windowSecondsSinceAdvance: 0, inventoryComplete: true,
            filesCovered: snapshot.fileCount, bytesCovered: snapshot.size,
          }),
          epoch: series.epoch + 1, baseSnapshotDbId: id,
        } : retryFields(series.consecutiveFailures, now)),
      }).where(unchanged)
        .returning({id: backupSeedSeries.id});
      if (!moved) return;
    }
    if (row || orphan) await db.update(backupSnapshots)
      .set(promote ? {seedPromotedAt: now} : {seedDroppedAt: now}).where(pendingSnapshot);
    if (promote) {
      // A late publisher needs the old epoch and base; reconciliation
      // cannot adopt a seed job. Leave running slices and current pins alone.
      // Late results lock the job before the series. We already hold the series,
      // so skip locked jobs. Their leases still protect the base until expiry
      // or a later promotion releases them.
      const staleLease = and(
        eq(backupJobs.orgId, series.orgId), eq(backupJobs.deviceId, series.deviceId),
        eq(backupJobs.seedSeriesId, seriesId), lt(backupJobs.seedBaseEpoch, series.epoch + 1),
        notInArray(backupJobs.status, [...IN_FLIGHT_BACKUP_JOB_STATUSES]),
        isNotNull(backupJobs.publishLeaseExpiresAt),
      );
      await db.update(backupJobs).set({publishLeaseExpiresAt: null}).where(sql`${backupJobs.id} IN (
        SELECT ${backupJobs.id} FROM ${backupJobs} WHERE ${staleLease} FOR UPDATE SKIP LOCKED
      )`);
    }
    if (promote && snapshot.coverageKind !== 'seed_checkpoint' && snapshot.fileIndexStatus !== 'complete') {
      runAfterDbContextCommit('backupSeedPromotion.requestIndex', async () => {
        const { enqueueSnapshotFileIndexHydration } = await import('../jobs/backupSnapshotFileIndexWorker');
        await enqueueSnapshotFileIndexHydration(id, 'result_brokered_read');
      });
    }
    // Result persistence already queues attestation. The verifier settles
    // under its row locks, so wake the normal scheduler only after commit.
    // A monitor repairing a missed decision already continues in this pass.
    if (promote && snapshot.coverageKind === 'seed_checkpoint' && caller !== 'monitor') {
      runAfterDbContextCommit('backupSeedPromotion.continue', async () => {
        const { processSeedMonitor } = await import('../jobs/backupSeedMonitor');
        await processSeedMonitor(seriesId);
      });
    }
    if (!promote && job && (ordinary || snapshot?.coverageKind === 'selection_complete')) {
      // The helper finished, but there is no usable restore point. Do not let
      // a retired snapshot contribute a successful job to health or SLA.
      await db.update(backupJobs).set({
        status: 'failed', errorCount: Math.max(1, job.errorCount ?? 0), updatedAt: now,
        errorLog: ordinary
          ? 'The complete backup did not match its verification details. Use the previous restore point while Breeze continues the backup.'
          : 'seed_snapshot_dropped',
      }).where(and(eq(backupJobs.id, job.id), eq(backupJobs.orgId, series.orgId), eq(backupJobs.seedSeriesId, seriesId)));
    }
  });
}
