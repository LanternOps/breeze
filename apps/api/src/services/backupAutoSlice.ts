import { and, eq, sql } from 'drizzle-orm';
import type { db } from '../db';
import { backupJobs, devices } from '../db/schema';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import { attestationStatementOf, parseAttestationStatement } from './backupAttestation';
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import { seedSelectionLock } from './backupSeedBlock';
import type { SeedJob } from './backupSeedPromotion';
import { completeBackupSql } from './backupSeedProtection';
import { pickSeedResult } from './backupSeedResultSchema';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const refusalReasons = {
  dispatch_unconfirmed: 'Breeze could not confirm which command started this backup',
  stamp_mismatch: 'The backup job no longer matches the original request',
  echo_mismatch: 'The backup result identifies a different job or part',
  parent_mismatch: 'The backup used a different previous restore point',
  unexpected_coverage: 'The backup reported conflicting file coverage',
  incomplete_result: 'The backup result is missing required details',
  reservation_mismatch: 'The backup could not use its reserved restore point',
  device_changed: 'The device no longer belongs to this backup selection',
  attestation_mismatch: 'The verification details do not match this backup',
  base_unavailable: 'Breeze could not confirm the previous backup is still usable',
  newer_backup: 'A newer backup finished first',
  series_changed: 'The backup series has already changed',
  entry_mismatch: 'The backup file counts do not match the previous restore point',
} as const;
type Refusal = keyof typeof refusalReasons;

const refusals = new Counter({
  name: 'breeze_backup_auto_slice_refusals_total',
  help: 'Automatic backup results refused by reason',
  labelNames: ['code'] as const,
  registers: [metricsRegistry],
});

export function refuseAutoResult(code: Refusal, details: object, jobId: string) {
  const errorLog = code === 'newer_backup'
    ? `${refusalReasons[code]}. Breeze kept the newer result. No action is needed.`
    : `${refusalReasons[code]} — retry the backup to create a restore point.`;
  console.warn(errorLog, {code, jobId});
  refusals.inc({code});
  return {errorLog, seedResult: {...details, autoRefusal: code}};
}

// Both discovery and the guarded write use the live job stamp. Storage cannot
// supply the accounting needed to advance a checkpoint.
export function canReconcileSnapshotSql() {
  return sql<boolean>`((
    ${backupJobs.seedOrdinal} IS NULL AND ${backupJobs.seedSeriesId} IS NULL AND ${backupJobs.seedSliceKind} IS NULL
  ) OR coalesce((
    ${backupJobs.seedOrdinal} = 1 AND ${backupJobs.seedBaseEpoch} = 0 AND ${backupJobs.seedSliceKind} = 'reconcile'
    AND ${backupJobs.seedResult}->'dispatch'->'autoSlice' = 'true'::jsonb
    AND ${backupJobs.seedResult}->'dispatch'->>'orgId' = ${backupJobs.orgId}::text
    AND ${backupJobs.seedResult}->'dispatch'->>'retrySeriesId' IS NOT DISTINCT FROM ${backupJobs.seedSeriesId}::text
  ), false))`;
}

export function autoDispatch(job: Pick<SeedJob, 'seedResult'>) {
  const dispatch = (job.seedResult as {dispatch?: Record<string, unknown>} | null)?.dispatch;
  return dispatch?.autoSlice === true ? dispatch : undefined;
}

// Called under the job lock. Both outcomes must still own the same selection,
// parent and write reservation. Keep those locks through snapshot insertion.
export async function autoPublicationRefusal(
  tx: Tx, job: SeedJob, result: ParsedBackupCommandResult, orgId: string, legacyFull: boolean, skipped = false,
): Promise<Refusal | 'closed_retry' | null> {
  const stamp = autoDispatch(job);
  const {snapshot, seedFit, seedCoverageKind} = result;
  if (stamp && typeof stamp.orgId === 'string' && stamp.orgId !== job.orgId) return 'device_changed';
  if (!stamp || stamp.orgId !== job.orgId || orgId !== job.orgId || !job.storageIdentity ||
      !job.configId || !job.baseSnapshotId ||
      job.seedSliceKind !== 'reconcile' || job.seedOrdinal !== 1 || job.seedBaseEpoch !== 0 ||
      job.seedSeriesId !== (stamp.retrySeriesId ?? null) ||
      typeof stamp.baseSnapshotDbId !== 'string' || typeof stamp.dispatchedAt !== 'string' ||
      !Number.isFinite(Date.parse(stamp.dispatchedAt)) ||
      ![stamp.layoutFingerprint, stamp.filterFingerprint, stamp.baseManifestSha256]
        .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return 'stamp_mismatch';
  if ((result.snapshotId !== undefined && result.snapshotId !== snapshot?.id) ||
      (result.jobId !== undefined && result.jobId !== job.id) ||
      result.seedSeriesId !== null || result.seedOrdinal !== 1 || result.seedBaseEpoch !== 0) return 'echo_mismatch';

  const declined = result.seedDeclinedReason === 'ordinary_run';
  if (!snapshot) {
    if (!skipped || !declined) return 'incomplete_result';
    const {seedSeriesId: _series, seedOrdinal: _ordinal, seedBaseEpoch: _epoch,
      seedDeclinedReason: _reason, ...extra} = pickSeedResult(result);
    return Object.values(extra).some(value => value !== undefined) || result.attestation !== undefined
      ? 'unexpected_coverage' : null;
  }
  const parent = snapshot.baseSnapshotId ?? null;
  if (parent !== job.baseSnapshotId && !(parent === null && (declined || legacyFull))) return 'parent_mismatch';
  if (parent === null && ((result.referencedFiles ?? 0) > 0 || (result.referencedBytes ?? 0) > 0)) return 'parent_mismatch';

  if (seedFit || declined || legacyFull) {
    const {seedSeriesId: _series, seedOrdinal: _ordinal, seedBaseEpoch: _epoch, ...extra} = pickSeedResult(result);
    if (seedFit) delete extra.seedFit;
    else if (declined) delete extra.seedDeclinedReason;
    else delete extra.seedStopReason;
    if (Object.values(extra).some(value => value !== undefined) || snapshot.coverageKind ||
        snapshot.coverage || snapshot.seedExcludeFingerprint !== undefined) return 'unexpected_coverage';
  } else if (seedCoverageKind !== 'seed_checkpoint' ||
      (snapshot.coverageKind && snapshot.coverageKind !== seedCoverageKind) ||
      snapshot.coverage?.seriesId != null || (snapshot.coverage?.ordinal !== undefined && snapshot.coverage.ordinal !== 1)) {
    return seedCoverageKind ? 'unexpected_coverage' : 'incomplete_result';
  }

  const [device] = await tx.select({version: devices.backupVersion, agentId: devices.agentId}).from(devices)
    .where(and(eq(devices.id, job.deviceId), eq(devices.orgId, orgId))).for('key share');
  if (!device) return 'device_changed';
  if (result.attestation !== undefined) {
    const raw = attestationStatementOf(result.attestation);
    const parsed = raw && parseAttestationStatement(raw);
    // The ordinary attestation step records unreadable statements. Only a
    // readable statement can contradict this job's publication details.
    if (parsed && parsed.ok && (parsed.statement.parentSnapshotId !== parent ||
        parsed.statement.dispatchedBaseSnapshotId !== job.baseSnapshotId || parsed.statement.snapshotId !== snapshot.id ||
        parsed.statement.jobId !== job.id || parsed.statement.agentId !== device.agentId)) return 'attestation_mismatch';
  }

  await tx.execute(seedSelectionLock(job, device.version));
  // A competing first checkpoint wins by opening the selection. A competing
  // fit leaves no series, so also fence on completed jobs since dispatch.
  const completeRetry = job.seedSeriesId && (seedFit || declined || legacyFull);
  const [check] = await tx.execute<{id: string; reason?: Refusal | 'closed_retry'}>(sql`
    WITH active AS (
      SELECT * FROM backup_seed_series
      WHERE org_id = ${orgId} AND device_id = ${job.deviceId} AND config_id = ${job.configId}
        AND feature_link_id IS NOT DISTINCT FROM ${job.featureLinkId}
        AND backup_mode IS NOT DISTINCT FROM ${job.backupMode}
        AND ${job.seedSeriesId ? sql`id = ${job.seedSeriesId}` : sql`closed_at IS NULL`}
      FOR UPDATE
    ), base AS (
      SELECT b.id, j.id AS base_job_id FROM backup_snapshots b
      JOIN backup_jobs j ON j.id = b.job_id AND j.org_id = b.org_id AND j.device_id = b.device_id AND j.config_id = b.config_id
      JOIN backup_snapshot_attestations a ON a.snapshot_db_id = b.id AND a.job_id = b.job_id
        AND a.org_id = b.org_id AND a.device_id = b.device_id AND a.storage_identity = b.storage_identity
        AND a.provider_snapshot_id = b.snapshot_id AND a.status = 'verified' AND a.manifest_sha256 = ${stamp.baseManifestSha256}
      WHERE b.id = ${stamp.baseSnapshotDbId} AND b.org_id = ${orgId} AND b.device_id = ${job.deviceId}
        AND b.config_id = ${job.configId} AND b.storage_identity = ${job.storageIdentity}
        AND b.snapshot_id = ${job.baseSnapshotId} AND ${completeBackupSql('b', 'j')}
        AND j.feature_link_id IS NOT DISTINCT FROM ${job.featureLinkId}
        AND j.backup_mode IS NOT DISTINCT FROM ${job.backupMode}
        AND NOT EXISTS (SELECT 1 FROM backup_snapshot_retirements t
          WHERE t.storage_identity = b.storage_identity AND t.snapshot_id = b.snapshot_id)
      FOR SHARE OF b, a
    )
    SELECT base.id, CASE
      WHEN NOT EXISTS (SELECT 1 FROM backup_snapshot_id_reservations r
        WHERE r.snapshot_id = ${snapshot.id} AND r.current_job_id = ${job.id}
          AND r.org_id = ${orgId} AND r.device_id = ${job.deviceId} AND r.config_id = ${job.configId}
          AND r.storage_identity = ${job.storageIdentity} AND r.source = 'server_minted'
          AND r.state IN ('reserved', 'sealing', 'abandoned') AND r.published_snapshot_db_id IS NULL
        FOR SHARE) THEN 'reservation_mismatch'
      ${completeRetry ? sql`WHEN EXISTS (SELECT 1 FROM active s
        WHERE s.closed_at IS NOT NULL AND s.layout_fingerprint = ${stamp.layoutFingerprint}
          AND s.filter_fingerprint = ${stamp.filterFingerprint})
        THEN 'closed_retry'` : sql``}
      WHEN EXISTS (SELECT 1 FROM backup_jobs newer
        WHERE newer.org_id = ${orgId} AND newer.device_id = ${job.deviceId} AND newer.config_id = ${job.configId}
          AND newer.feature_link_id IS NOT DISTINCT FROM ${job.featureLinkId}
          AND newer.backup_mode IS NOT DISTINCT FROM ${job.backupMode} AND newer.id <> base.base_job_id AND newer.id <> ${job.id}
          AND newer.completed_at >= ${stamp.dispatchedAt}::timestamptz
          AND (newer.status IN ('completed', 'completed_with_errors') OR EXISTS (
            SELECT 1 FROM backup_snapshots done WHERE done.job_id = newer.id AND done.org_id = newer.org_id
              AND done.device_id = newer.device_id AND ${completeBackupSql('done', 'newer')})))
      THEN 'newer_backup'
      WHEN NOT (${job.seedSeriesId ? sql`EXISTS (SELECT 1 FROM active s WHERE s.id = ${job.seedSeriesId} AND s.closed_at IS NULL
        AND s.base_snapshot_db_id = base.id AND s.storage_identity = ${job.storageIdentity}
        AND s.layout_fingerprint = ${stamp.layoutFingerprint} AND s.filter_fingerprint = ${stamp.filterFingerprint}
        AND s.phase = 'reconciling' AND s.epoch = 0 AND s.next_ordinal = 1 AND s.pending_snapshot_db_id IS NULL)`
        : sql`NOT EXISTS (SELECT 1 FROM active)`}) THEN 'series_changed'
    END AS reason FROM base`);
  return check?.id === stamp.baseSnapshotDbId ? check.reason ?? null : 'base_unavailable';
}

// A skip has no new restore point to verify. Wait for the selection's next
// scheduled run, or one day for manual selections without a schedule.
export async function nextSkippedRetry(job: Pick<SeedJob, 'deviceId' | 'configId' | 'featureLinkId'>, now: Date) {
  if (job.featureLinkId) {
    const {resolveBackupConfigForDevice} = await import('./featureConfigResolver');
    const policy = await resolveBackupConfigForDevice(job.deviceId);
    if (policy?.featureLinkId === job.featureLinkId && policy.configId === job.configId) {
      const schedule = policy.settings?.schedule as import('../routes/backup/types').BackupPolicySchedule | undefined;
      if (schedule?.frequency && schedule.time) {
        const {getNextRun} = await import('../routes/backup/helpers');
        try {
          const next = getNextRun(schedule, policy.resolvedTimezone);
          if (next) return new Date(next);
        } catch {
          // Date arithmetic on a stored value of another type: one day. The scheduler names such a schedule.
        }
      }
    }
  }
  return new Date(+now + 86_400_000);
}
