import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, backupSeedSeries, backupSnapshots, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema';
import { disableJitForIndexReads, snapshotIndexEntries } from './backupSnapshotIndexEntries';

type Checkpoint = Pick<typeof backupSnapshots.$inferSelect,
  'id' | 'orgId' | 'deviceId' | 'configId' | 'jobId' | 'seedSeriesId' | 'seedOrdinal' |
  'seedPromotedAt' | 'seedDroppedAt' | 'fileIndexStatus' | 'captureEndedAt'
> & Pick<typeof backupJobs.$inferSelect, 'featureLinkId' | 'backupMode'>;

// The caller holds the predecessor FOR UPDATE. Skip a busy series or successor
// rather than waiting behind promotion or another retirement in reverse order.
export async function canReleaseCheckpoint(
  row: Checkpoint,
  now: Date,
  resolveConfig: (jobId: string) => Promise<{ retentionDays?: number } | null>,
): Promise<boolean> {
  if (row.seedDroppedAt) return true;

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
    if (!series || series.pending === row.id || !row.seedPromotedAt) return false;
    if (series.base !== row.id) return successorAccountsForPaths(row, row.seedSeriesId);
    if (!series.closedAt || series.phase !== 'superseded') return false;
  }

  // A device move can remove the series and reset the file index. This
  // independent age/selection rule needs neither a series nor an index.
  if (!row.captureEndedAt) return false;
  const [later] = await db.select({ id: backupSnapshots.id })
    .from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId))
    .where(and(
      eq(backupSnapshots.orgId, row.orgId),
      eq(backupSnapshots.deviceId, row.deviceId),
      sql`${backupSnapshots.configId} IS NOT DISTINCT FROM ${row.configId}`,
      sql`${backupJobs.featureLinkId} IS NOT DISTINCT FROM ${row.featureLinkId}`,
      sql`${backupJobs.backupMode} IS NOT DISTINCT FROM ${row.backupMode}`,
      gt(backupSnapshots.timestamp, row.captureEndedAt),
      isNull(backupSnapshots.seedDroppedAt),
      or(
        and(isNull(backupSnapshots.coverageKind), inArray(backupJobs.status, ['completed', 'completed_with_errors'])),
        and(eq(backupSnapshots.coverageKind, 'selection_complete'), isNotNull(backupSnapshots.seedPromotedAt),
          inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES)),
      ),
    )).limit(1).for('share', { of: backupSnapshots, skipLocked: true });
  if (later) return true;
  const days = (await resolveConfig(row.jobId))?.retentionDays;
  return typeof days === 'number' && days > 0 && row.captureEndedAt.getTime() + days * 86_400_000 <= now.getTime();
}

async function successorAccountsForPaths(row: Checkpoint, seriesId: string): Promise<boolean> {
  if (row.fileIndexStatus !== 'complete' || row.seedOrdinal === null) return false;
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
  if (!next || next.fileIndexStatus !== 'complete') return false;
  const result = next.seedResult as Record<string, unknown> | null;
  const filtered = result?.seedFilesDroppedByFilter;
  const deleted = result?.seedFilesDroppedDeleted;
  if (typeof filtered !== 'number' || !Number.isSafeInteger(filtered) || filtered < 0 ||
      typeof deleted !== 'number' || !Number.isSafeInteger(deleted) || deleted < 0) return false;

  // Both snapshots are locked through deletion. Compare their effective
  // indexes in Postgres, preserving duplicate paths from overlapping roots.
  await disableJitForIndexReads(db);
  const [count] = await db.execute<{ missing: string }>(sql`
    SELECT count(*) AS missing FROM (
      SELECT source_path FROM ${snapshotIndexEntries(row.id)}
      EXCEPT ALL
      SELECT source_path FROM ${snapshotIndexEntries(next.id)}
    ) AS absent
  `);
  return Number(count?.missing) === filtered + deleted;
}
