import { and, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { tightenStatementTimeout, lockTimeoutWasChanged } from '../db/lockTimeout';
import { backupSnapshotAttestations } from '../db/schema/backupSnapshotAttestations';
import { pgErrorCode } from '../utils/pgErrors';
import { attestationJoinColumns, evaluateRestoreIntegrity, joinedAttestation } from './backupRestoreIntegrity';
import { restoreGateRefusesSnapshot } from './backupRestoreGate';
import { backupJobs, backupSeedSeries, backupSnapshots, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema';
import { disableJitForIndexReads, snapshotIndexEntries } from './backupSnapshotIndexEntries';

type Checkpoint = Pick<typeof backupSnapshots.$inferSelect,
  'id' | 'orgId' | 'deviceId' | 'configId' | 'jobId' | 'seedSeriesId' | 'seedOrdinal' |
  'seedPromotedAt' | 'seedDroppedAt' | 'fileIndexStatus' | 'captureEndedAt'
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
    const [series] = await db.select({
      base: backupSeedSeries.baseSnapshotDbId,
      pending: backupSeedSeries.pendingSnapshotDbId,
      closedAt: backupSeedSeries.closedAt,
      phase: backupSeedSeries.phase,
    }).from(backupSeedSeries).where(and(
      eq(backupSeedSeries.id, row.seedSeriesId),
      eq(backupSeedSeries.orgId, row.orgId),
      eq(backupSeedSeries.deviceId, row.deviceId),
    )).for('share', { skipLocked: true });
    if (!series) return 'notDue';
    if (row.seedDroppedAt) {
      return series.base === row.id || series.pending === row.id ? warnRetained(row, 'droppedPointer') : null;
    }
    if (series.pending === row.id || !row.seedPromotedAt) return 'notDue';
    if (series.base !== row.id) return predecessorRetentionReason(row, row.seedSeriesId);
    if (!series.closedAt || series.phase !== 'superseded') return 'notDue';
  } else if (row.seedDroppedAt) return null;

  // A device move can remove the series and reset the file index. This
  // independent age/selection rule needs neither a series nor an index.
  const captureEnd = row.captureEndedAt;
  if (!captureEnd) return 'notDue';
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
      return null;
    }
    [candidate] = await readLater(candidate.id);
  }
  const days = (await resolveConfig(row.jobId))?.retentionDays;
  return typeof days === 'number' && days > 0 && captureEnd.getTime() + days * 86_400_000 <= now.getTime()
    ? null : 'notDue';
}

async function predecessorRetentionReason(row: Checkpoint, seriesId: string): Promise<SeedRetentionReason | null> {
  if (row.fileIndexStatus !== 'complete' || row.seedOrdinal === null) return 'notDue';
  // A pinned or locked older row still needs its immediate successor.
  // Deliberately do not SKIP LOCKED here: a plain MVCC read sees it until
  // retirement commits. Promotion is excluded by the series share lock.
  if (row.seedOrdinal > 1) {
    const [older] = await db.select({ id: backupSnapshots.id }).from(backupSnapshots).where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.seedSeriesId, seriesId),
      lt(backupSnapshots.seedOrdinal, row.seedOrdinal),
      isNotNull(backupSnapshots.seedPromotedAt),
      isNull(backupSnapshots.seedDroppedAt),
    )).limit(1);
    if (older) return 'olderCheckpoint';
  }
  // Only the immediately following slice accounts for this slice's paths.
  // A retry uses the same ordinal, but only one attempt can be promoted.
  const [next] = await db.select({
    id: backupSnapshots.id,
    fileIndexStatus: backupSnapshots.fileIndexStatus,
    seedResult: backupJobs.seedResult,
  }).from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
    .where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.deviceId, row.deviceId),
      eq(backupSnapshots.seedSeriesId, seriesId),
      eq(backupSnapshots.seedOrdinal, row.seedOrdinal + 1),
      isNotNull(backupSnapshots.seedPromotedAt),
      isNull(backupSnapshots.seedDroppedAt),
    )).for('share', { of: backupSnapshots, skipLocked: true });
  if (!next || next.fileIndexStatus !== 'complete') return 'notDue';
  const result = next.seedResult as Record<string, unknown> | null;
  const filtered = result?.seedFilesDroppedByFilter;
  const deleted = result?.seedFilesDroppedDeleted;
  if (typeof filtered !== 'number' || !Number.isSafeInteger(filtered) || filtered < 0 ||
      typeof deleted !== 'number' || !Number.isSafeInteger(deleted) || deleted < 0) return 'notDue';

  const expected = filtered + deleted;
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
