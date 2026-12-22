import { QueryBuilder } from 'drizzle-orm/pg-core';
import { and, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { tightenStatementTimeout, lockTimeoutWasChanged } from '../db/lockTimeout';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { pgErrorCode } from '../utils/pgErrors';
import { attestationJoinColumns, evaluateRestoreIntegrity, joinedAttestation } from './backupRestoreIntegrity';
import { restoreGateRefusesSnapshot } from './backupRestoreGate';
import { backupJobs, backupSeedSeries, backupSnapshots, restoreJobs, IN_FLIGHT_BACKUP_JOB_STATUSES, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema';
import { recoveryTokens } from '../db/schema/recoveryTokens';
import { backupChains } from '../db/schema/applicationBackup';
import { resolveBackupPublishMarginMs, resolveBackupRestorePinLingerMs } from './backupGcKnobs';
import { disableJitForIndexReads, snapshotIndexEntries } from './backupSnapshotIndexEntries';
import { laterSeriesSql } from './backupSeedBlock';

type Checkpoint = Pick<typeof backupSnapshots.$inferSelect,
  'id' | 'orgId' | 'deviceId' | 'configId' | 'jobId' | 'seedSeriesId' | 'seedOrdinal' |
  'seedPromotedAt' | 'seedDroppedAt' | 'fileIndexStatus' | 'captureEndedAt' | 'coverageKind'
> & Pick<typeof backupJobs.$inferSelect, 'featureLinkId' | 'backupMode'>;

export type SeedRetentionReason = 'notDue' | 'olderCheckpoint' | 'droppedPointer'
  | 'indexMismatch' | 'indexTimeout' | 'indexError';

function warnRetained(
  row: Checkpoint,
  reason: SeedRetentionReason,
  details?: { expected: number; found: number } | { errorClass: string },
): SeedRetentionReason {
  console.warn({
    event: 'backup_checkpoint_retained', snapshotId: row.id, seriesId: row.seedSeriesId,
    ordinal: row.seedOrdinal, reason, ...details,
  });
  return reason;
}

// Null permits retirement subject to the ordinary holds and pins.
// The caller holds the predecessor FOR UPDATE. Skip a busy series or successor
// rather than waiting behind promotion or another retirement in reverse order.
export async function checkpointRetentionReason(
  row: Checkpoint,
  now: Date,
  resolveConfig: (jobId: string) => Promise<{ retentionDays?: number } | null>,
  readableRoot: (row: { keyLayout: unknown; keyPrefix: unknown }) => boolean,
): Promise<SeedRetentionReason | null> {
  if (row.seedSeriesId) {
    const unconfirmedPart = (row.coverageKind === 'seed_checkpoint' || row.coverageKind === 'selection_complete')
      && !row.seedPromotedAt && !row.seedDroppedAt;
    const [series] = await db.select({
      laterSeries: unconfirmedPart ? laterSeriesSql() : sql<boolean>`false`,
      base: backupSeedSeries.baseSnapshotDbId,
      pending: backupSeedSeries.pendingSnapshotDbId,
      closedAt: backupSeedSeries.closedAt,
    }).from(backupSeedSeries).where(and(
      eq(backupSeedSeries.id, row.seedSeriesId),
      eq(backupSeedSeries.orgId, row.orgId),
      eq(backupSeedSeries.deviceId, row.deviceId),
    )).for('share', { skipLocked: true });
    if (!series) return 'notDue';
    if (row.seedDroppedAt) {
      return series.base === row.id || series.pending === row.id ? warnRetained(row, 'droppedPointer') : null;
    }
    if (series.pending === row.id) return 'notDue';
    // Ordinary completion can displace any part, including the final one.
    // A backup that fit in one run has no coverage kind and keeps its late
    // verdict. The caller still checks every pin before retirement.
    if (!row.seedPromotedAt) {
      return unconfirmedPart && series.closedAt && series.laterSeries && series.base !== row.id ? null : 'notDue';
    }
    // A closed series may already have lost its base to ordinary retention.
    // Every promoted checkpoint has its own independent release date.
    if (series.closedAt && await closedCheckpointDue(row, now, resolveConfig, readableRoot)) return null;
    if (series.base === row.id) return 'notDue';
    return predecessorRetentionReason(row, row.seedSeriesId, now);
  }
  if (row.seedDroppedAt) return null;
  return await closedCheckpointDue(row, now, resolveConfig, readableRoot) ? null : 'notDue';
}

async function closedCheckpointDue(
  row: Checkpoint,
  now: Date,
  resolveConfig: (jobId: string) => Promise<{ retentionDays?: number } | null>,
  readableRoot: (row: { keyLayout: unknown; keyPrefix: unknown }) => boolean,
): Promise<boolean> {
  // A device move can remove the series and reset the file index. This
  // independent age/selection rule needs neither a series nor an index.
  const captureEnd = row.captureEndedAt;
  if (!captureEnd) return false;
  // Lock only as far as the first usable keeper. A refused row must not
  // mask a second same-selection candidate. UUID order is stable across reads.
  const readLater = (afterId?: string) => db.select({
    id: backupSnapshots.id,
    deviceId: backupSnapshots.deviceId,
    jobId: backupSnapshots.jobId,
    snapshotId: backupSnapshots.snapshotId,
    storageIdentity: backupSnapshots.storageIdentity,
    keyLayout: backupSnapshots.keyLayout,
    keyPrefix: backupSnapshots.keyPrefix,
    integrityStatus: backupSnapshots.integrityStatus,
    attestation: attestationJoinColumns(),
  })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
    .leftJoin(backupSnapshotAttestations, eq(backupSnapshotAttestations.snapshotDbId, backupSnapshots.id))
    .where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.deviceId, row.deviceId),
      sql`${backupSnapshots.configId} IS NOT DISTINCT FROM ${row.configId}`,
      sql`${backupJobs.featureLinkId} IS NOT DISTINCT FROM ${row.featureLinkId}`,
      sql`${backupJobs.backupMode} IS NOT DISTINCT FROM ${row.backupMode}`,
      gt(backupSnapshots.timestamp, captureEnd),
      afterId ? gt(backupSnapshots.id, afterId) : undefined,
      isNull(backupSnapshots.seedDroppedAt),
      or(
        and(isNull(backupSnapshots.coverageKind), inArray(backupJobs.status, ['completed', 'completed_with_errors'])),
        and(eq(backupSnapshots.coverageKind, 'selection_complete'), isNotNull(backupSnapshots.seedPromotedAt),
          inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES)),
      ),
    )).orderBy(backupSnapshots.id).limit(1).for('share', { of: backupSnapshots, skipLocked: true });
  let [candidate] = await readLater();
  while (candidate) {
    if (readableRoot(candidate) &&
        !restoreGateRefusesSnapshot(evaluateRestoreIntegrity(candidate, joinedAttestation(candidate.attestation)))) {
      return true;
    }
    [candidate] = await readLater(candidate.id);
  }
  const days = (await resolveConfig(row.jobId))?.retentionDays;
  return typeof days === 'number' && days > 0 && captureEnd.getTime() + days * 86_400_000 <= now.getTime();
}

// Mirror the pins in backupRetention's locked retirement check. Device-wide
// holds already cover the candidate itself. A broken index is not a pin.
function heldOrPinned(now: Date) {
  const query = new QueryBuilder();
  const linger = new Date(now.getTime() - resolveBackupRestorePinLingerMs());
  const margin = new Date(now.getTime() - resolveBackupPublishMarginMs());
  return or(
    eq(backupSnapshots.legalHold, true),
    exists(query.select({ id: backupJobs.id }).from(backupJobs).where(and(
      eq(backupJobs.baseSnapshotId, backupSnapshots.snapshotId),
      eq(backupJobs.storageIdentity, backupSnapshots.storageIdentity),
      or(inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES), gt(backupJobs.publishLeaseExpiresAt, margin)),
    ))),
    exists(query.select({ id: restoreJobs.id }).from(restoreJobs).where(and(
      eq(restoreJobs.snapshotId, backupSnapshots.id),
      or(and(inArray(restoreJobs.status, ['pending', 'running']), isNotNull(restoreJobs.commandId)),
        gt(restoreJobs.createdAt, linger)),
    ))),
    exists(query.select({ id: recoveryTokens.id }).from(recoveryTokens).where(and(
      eq(recoveryTokens.snapshotId, backupSnapshots.id),
      or(inArray(recoveryTokens.status, ['active', 'authenticated']),
        and(isNull(recoveryTokens.completedAt), gt(recoveryTokens.expiresAt, linger))),
    ))),
    exists(query.select({ id: backupChains.id }).from(backupChains).where(and(
      eq(backupChains.fullSnapshotId, backupSnapshots.id), eq(backupChains.isActive, true),
    ))),
  );
}

async function predecessorRetentionReason(row: Checkpoint, seriesId: string, now: Date): Promise<SeedRetentionReason | null> {
  if (row.fileIndexStatus !== 'complete' || row.seedOrdinal === null) return 'notDue';
  // A pinned or held older row still needs its immediate successor.
  // Deliberately do not SKIP LOCKED here: a plain MVCC read sees it until
  // retirement commits. Promotion is excluded by the series share lock.
  if (row.seedOrdinal > 1) {
    const [older] = await db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.seedSeriesId, seriesId),
      lt(backupSnapshots.seedOrdinal, row.seedOrdinal),
      heldOrPinned(now),
      isNotNull(backupSnapshots.seedPromotedAt),
      isNull(backupSnapshots.seedDroppedAt),
    )).limit(1);
    if (older) return 'olderCheckpoint';
  }
  // Pick the nearest surviving promotion BEFORE skipping locks. A busy
  // successor must defer this comparison, never redirect it to a later one.
  const nearest = new QueryBuilder().select({ id: backupSnapshots.id }).from(backupSnapshots)
    .where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.deviceId, row.deviceId),
      eq(backupSnapshots.seedSeriesId, seriesId),
      gt(backupSnapshots.seedOrdinal, row.seedOrdinal),
      isNotNull(backupSnapshots.seedPromotedAt),
      isNull(backupSnapshots.seedDroppedAt),
    )).orderBy(backupSnapshots.seedOrdinal).limit(1);
  const [next] = await db.select({
    id: backupSnapshots.id,
    fileIndexStatus: backupSnapshots.fileIndexStatus,
    seedOrdinal: backupSnapshots.seedOrdinal,
    baseSnapshotId: backupJobs.baseSnapshotId,
    seedResult: backupJobs.seedResult,
  }).from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
    .where(eq(backupSnapshots.id, nearest))
    .for('share', { of: backupSnapshots, skipLocked: true });
  if (!next || next.fileIndexStatus !== 'complete' || next.seedOrdinal === null) return 'notDue';
  let expected = dropCount(next.seedResult);
  if (expected === null) return 'notDue';
  if (next.seedOrdinal > row.seedOrdinal + 1) {
    // A retry uses the same ordinal, but only one attempt can be promoted.
    // Dropped attempts can still be checkpointed. Follow the published
    // parent IDs backwards rather than counting every job at an ordinal.
    const jobs = await db.select({
      id: backupJobs.id, seedOrdinal: backupJobs.seedOrdinal, snapshotId: backupJobs.snapshotId,
      baseSnapshotId: backupJobs.baseSnapshotId, seedResult: backupJobs.seedResult,
    }).from(backupJobs).where(and(
      eq(backupJobs.orgId, row.orgId), eq(backupJobs.deviceId, row.deviceId),
      eq(backupJobs.seedSeriesId, seriesId), eq(backupJobs.status, 'checkpointed'),
      gte(backupJobs.seedOrdinal, row.seedOrdinal), lt(backupJobs.seedOrdinal, next.seedOrdinal),
    ));
    const byId = new Map<string, typeof jobs[number] | null>();
    for (const job of jobs) {
      if (job.snapshotId) byId.set(job.snapshotId, byId.has(job.snapshotId) ? null : job);
    }
    let parent = next.baseSnapshotId;
    for (let ordinal = next.seedOrdinal - 1; ordinal > row.seedOrdinal; ordinal--) {
      const job = parent && byId.get(parent);
      if (!job || job.seedOrdinal !== ordinal) return 'notDue';
      const drops = dropCount(job.seedResult);
      if (drops === null || !Number.isSafeInteger(expected + drops)) return 'notDue';
      expected += drops;
      parent = job.baseSnapshotId;
    }
    if (!parent || byId.get(parent)?.id !== row.jobId) return 'notDue';
  }
  try {
    const found = await withDbTransaction(() => countMissingEntries(row.id, next.id));
    return found === expected ? null : warnRetained(row, 'indexMismatch', { expected, found });
  } catch (error) {
    const code = pgErrorCode(error);
    return warnRetained(row, code === '57014' ? 'indexTimeout' : 'indexError', {
      errorClass: code ?? (error instanceof Error ? error.constructor.name : 'unknown'),
    });
  }
}

function dropCount(value: unknown): number | null {
  const result = value as Record<string, unknown> | null;
  const filtered = result?.seedFilesDroppedByFilter;
  const deleted = result?.seedFilesDroppedDeleted;
  if (typeof filtered !== 'number' || !Number.isSafeInteger(filtered) || filtered < 0 ||
      typeof deleted !== 'number' || !Number.isSafeInteger(deleted) || deleted < 0 ||
      !Number.isSafeInteger(filtered + deleted)) return null;
  return filtered + deleted;
}

const INDEX_COMPARISON_TIMEOUT_MS = 15_000;

/**
 * W04b must count drops in the same units as FilesBackedUp and file_count:
 * every manifest entry, including directories and symlinks, with duplicate
 * paths from overlapping roots counted separately. Compare effective trees.
 * A complete index can be rebuilt (forced hydration or changed attestation),
 * so both snapshots stay locked. A failed savepoint restores the timeout.
 */
async function countMissingEntries(before: string, after: string): Promise<number> {
  const priorMs = await tightenStatementTimeout(db, INDEX_COMPARISON_TIMEOUT_MS);
  if (priorMs === null) throw new Error('Missing statement timeout');
  await disableJitForIndexReads(db);
  const [count] = await db.execute<{ missing: string }>(sql`
    SELECT count(*) AS missing FROM (
      SELECT source_path FROM ${snapshotIndexEntries(before)}
      EXCEPT ALL
      SELECT source_path FROM ${snapshotIndexEntries(after)}
    ) AS absent
  `);
  if (lockTimeoutWasChanged(priorMs, INDEX_COMPARISON_TIMEOUT_MS)) {
    await db.execute(sql`SELECT set_config('statement_timeout', ${`${priorMs}ms`}, true)`);
  }
  const missing = Number(count?.missing);
  if (!Number.isSafeInteger(missing) || missing < 0) throw new Error('Invalid index count');
  return missing;
}
