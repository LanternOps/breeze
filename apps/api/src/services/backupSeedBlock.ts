import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { db } from '../db';
import { backupJobs, backupSeedSeries, backupSnapshots, devices, IN_FLIGHT_BACKUP_JOB_STATUSES, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema';
import type { SnapshotKeyRoot } from './backupKeyLayout';
import { backupHelperSupportsQueue } from './backupHelperCapabilities';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Selection = Pick<typeof backupSeedSeries.$inferSelect, 'orgId' | 'deviceId' | 'configId' | 'featureLinkId' | 'backupMode'>;
type Layout = {
  storageIdentity: string;
  root: SnapshotKeyRoot;
  incarnationStartedAt: Date | null;
  payload: Record<string, unknown>;
};
type Candidate = {snapshotId: string; baseAttestation: {manifestSha256: string} | null};
type Stamp = ReturnType<typeof seedFingerprints> & {
  ordinal: number;
  baseEpoch: number;
  seriesId: string | null;
  sliceKind: 'seed' | 'reconcile';
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function seedFingerprints({payload, storageIdentity, root, incarnationStartedAt}: Layout) {
  // Absent means helper-local defaults, whereas [] explicitly turns excludes off.
  const filters = Array.isArray(payload.excludes)
    ? [...new Set(payload.excludes.map(s => String(s).trim().replaceAll('\\', '/')))].sort()
    : null;
  return {
    layoutFingerprint: digest([payload.paths, storageIdentity, root.layout, root.prefix, incarnationStartedAt]),
    filterFingerprint: digest(filters),
  };
}

export function buildSeedBlock(stamp: Stamp, candidate: Candidate | null) {
  if (candidate ? !candidate.baseAttestation?.manifestSha256 : stamp.ordinal !== 1 || !stamp.seriesId) {
    throw new Error('base_unavailable');
  }
  return {
    protocolVersion: 1, ...stamp,
    baseSnapshotId: candidate?.snapshotId ?? null,
    baseManifestSha256: candidate?.baseAttestation?.manifestSha256 ?? null,
    sliceMaxSeconds: stamp.ordinal === 1 ? 3600 : 28800,
    windowClosesAt: null, stopPublishSeconds: 900, reserveSeconds: 7200, lowWaterFraction: 0.1,
  };
}
export type SeedBlock = ReturnType<typeof buildSeedBlock>;

// Keep in sync with the private selectionLockKey in backupJobCreation, including
// the wider lock taken when the device cannot serialize its own workloads.
export function seedSelectionLock(s: Selection, version: string | null) {
  const key = backupHelperSupportsQueue(version)
    ? `selection:${s.orgId}:${s.deviceId}:${s.configId}:${s.featureLinkId ?? 'legacy'}:${s.backupMode ?? 'legacy'}`
    : `selection:${s.orgId}:${s.deviceId}:${s.backupMode ?? 'legacy'}`;
  return sql`select pg_advisory_xact_lock(hashtext('backup-job'), hashtext(${key}))`;
}

export async function prepareSeedDispatch(tx: Tx, input: Layout & {
  jobId: string; deviceId: string; orgId: string; configId: string;
}) {
  const {jobId, deviceId, orgId, configId, storageIdentity} = input;
  const [job] = await tx.select({
    featureLinkId: backupJobs.featureLinkId, backupMode: backupJobs.backupMode,
    seedSeriesId: backupJobs.seedSeriesId, backupVersion: devices.backupVersion,
  }).from(backupJobs).innerJoin(devices, eq(backupJobs.deviceId, devices.id)).where(and(
    eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), eq(backupJobs.orgId, orgId),
    eq(backupJobs.configId, configId), eq(devices.orgId, orgId),
    inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
  )).limit(1);
  if (!job) throw new Error('base_unavailable');
  const selection = {deviceId, orgId, configId, featureLinkId: job.featureLinkId, backupMode: job.backupMode};
  await tx.execute(seedSelectionLock(selection, job.backupVersion));
  const [series] = await tx.select().from(backupSeedSeries).where(and(
    eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.deviceId, deviceId), eq(backupSeedSeries.configId, configId),
    sql`${backupSeedSeries.featureLinkId} IS NOT DISTINCT FROM ${job.featureLinkId}`,
    sql`${backupSeedSeries.backupMode} IS NOT DISTINCT FROM ${job.backupMode}`,
    isNull(backupSeedSeries.closedAt),
  )).for('update');
  const fingerprints = seedFingerprints(input);
  if (job.seedSeriesId && job.seedSeriesId !== series?.id) throw new Error('base_unavailable');
  if (series) {
    const recovered = series.hold === 'helper_downgraded' ||
      (series.hold === 'paused' && series.holdReason === 'seeding_disabled');
    if (series.pendingSnapshotDbId || (series.hold && !recovered) ||
        series.layoutFingerprint !== fingerprints.layoutFingerprint || series.storageIdentity !== storageIdentity) {
      if (job.seedSeriesId) throw new Error('base_unavailable');
      return undefined;
    }
    if (recovered) await tx.update(backupSeedSeries).set({hold: null, holdReason: null, updatedAt: new Date()})
      .where(eq(backupSeedSeries.id, series.id));
  }
  return { ...selection, storageIdentity, jobId, fingerprints, seriesId: series?.id ?? null,
    priorCompleteBase: series?.epoch === 0 ? series.baseSnapshotDbId : null,
    ordinal: series?.nextOrdinal ?? 1, baseEpoch: series?.epoch ?? 0,
    sliceKind: series?.phase === 'reconciling' ? 'reconcile' as const : 'seed' as const };
}

export async function stampSeedDispatch(
  tx: Tx, plan: NonNullable<Awaited<ReturnType<typeof prepareSeedDispatch>>>, candidate: Candidate | null,
) {
  const {jobId, fingerprints, ordinal, baseEpoch, sliceKind, ...identity} = plan;
  let {seriesId} = identity;
  if (plan.priorCompleteBase && !candidate) throw new Error('base_unavailable');
  if (!seriesId && !candidate) {
    // An ordinary full fallback (e.g. no *verified* base) is not a first backup.
    const [prior] = await tx.select({id: backupSnapshots.id}).from(backupSnapshots)
      .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId)).where(and(
        eq(backupSnapshots.orgId, plan.orgId), eq(backupSnapshots.deviceId, plan.deviceId),
        eq(backupSnapshots.configId, plan.configId), isNull(backupSnapshots.seedDroppedAt),
        sql`${backupJobs.featureLinkId} IS NOT DISTINCT FROM ${plan.featureLinkId}`,
        sql`${backupJobs.backupMode} IS NOT DISTINCT FROM ${plan.backupMode}`,
        inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES),
        sql`${backupSnapshots.coverageKind} IS DISTINCT FROM 'seed_checkpoint'`,
      )).limit(1);
    if (prior) return undefined;
    const [opened] = await tx.insert(backupSeedSeries).values({
      orgId: plan.orgId, configId: plan.configId, deviceId: plan.deviceId,
      featureLinkId: plan.featureLinkId, backupMode: plan.backupMode,
      storageIdentity: plan.storageIdentity, ...fingerprints, phase: 'inventorying',
    }).returning({id: backupSeedSeries.id});
    if (!opened) throw new Error('base_unavailable');
    seriesId = opened.id;
  }
  const block = buildSeedBlock({seriesId, ordinal, baseEpoch, sliceKind, ...fingerprints}, candidate);
  const [stamped] = await tx.update(backupJobs).set({
    seedSeriesId: seriesId, seedOrdinal: ordinal, seedBaseEpoch: baseEpoch, seedSliceKind: sliceKind,
    // A later run may need to open a series at publish. Keep its dispatch-time
    // fingerprints through progress updates, never reconstruct them from mutable policy.
    seedResult: {dispatch: fingerprints}, fullBackupReason: null,
  }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, plan.orgId), eq(backupJobs.deviceId, plan.deviceId),
    inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES))).returning({id: backupJobs.id});
  if (!stamped) throw new Error('base_unavailable');
  return block;
}

