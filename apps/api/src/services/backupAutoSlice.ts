import { and, eq, sql } from 'drizzle-orm';
import type { db } from '../db';
import { devices } from '../db/schema';
import type { ParsedBackupCommandResult } from '../routes/backup/resultSchemas';
import { attestationStatementOf, parseAttestationStatement } from './backupAttestation';
import { seedSelectionLock } from './backupSeedBlock';
import type { SeedJob } from './backupSeedPromotion';
import { pickSeedResult } from './backupSeedResultSchema';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const AUTO_RESULT_REFUSAL =
  'The result no longer matches this backup or its previous restore point. No new restore point was saved. Retry the backup.';

export function autoDispatch(job: Pick<SeedJob, 'seedResult'>) {
  const dispatch = (job.seedResult as {dispatch?: Record<string, unknown>} | null)?.dispatch;
  return dispatch?.autoSlice === true ? dispatch : undefined;
}

// Called under the job lock. Both outcomes must still own the same selection,
// parent and write reservation. Keep those locks through snapshot insertion.
export async function matchesAutoPublication(
  tx: Tx, job: SeedJob, result: ParsedBackupCommandResult, orgId: string,
) {
  const stamp = autoDispatch(job);
  const {snapshot, seedFit, seedCoverageKind} = result;
  if (!stamp || stamp.orgId !== job.orgId || orgId !== job.orgId || !job.storageIdentity ||
      !job.configId || !job.baseSnapshotId || !snapshot || snapshot.baseSnapshotId !== job.baseSnapshotId ||
      (result.snapshotId !== undefined && result.snapshotId !== snapshot.id) ||
      (result.jobId !== undefined && result.jobId !== job.id) ||
      job.seedSliceKind !== 'reconcile' || job.seedOrdinal !== 1 || job.seedBaseEpoch !== 0 ||
      job.seedSeriesId !== (stamp.retrySeriesId ?? null) ||
      result.seedSeriesId !== null || result.seedOrdinal !== 1 || result.seedBaseEpoch !== 0 ||
      typeof stamp.baseSnapshotDbId !== 'string' || typeof stamp.dispatchedAt !== 'string' ||
      !Number.isFinite(Date.parse(stamp.dispatchedAt)) ||
      ![stamp.layoutFingerprint, stamp.filterFingerprint, stamp.baseManifestSha256]
        .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return false;

  if (seedFit) {
    const {seedFit: _fit, seedSeriesId: _series, seedOrdinal: _ordinal, seedBaseEpoch: _epoch, ...extra} = pickSeedResult(result);
    if (Object.values(extra).some(value => value !== undefined) || snapshot.coverageKind ||
        snapshot.coverage || snapshot.seedExcludeFingerprint !== undefined) return false;
  } else if (seedCoverageKind !== 'seed_checkpoint' ||
      (snapshot.coverageKind && snapshot.coverageKind !== seedCoverageKind) ||
      snapshot.coverage?.seriesId != null || (snapshot.coverage?.ordinal !== undefined && snapshot.coverage.ordinal !== 1)) {
    return false;
  }

  const [device] = await tx.select({version: devices.backupVersion, agentId: devices.agentId}).from(devices)
    .where(and(eq(devices.id, job.deviceId), eq(devices.orgId, orgId))).for('share');
  if (!device) return false;
  if (result.attestation !== undefined) {
    const raw = attestationStatementOf(result.attestation);
    const parsed = raw && parseAttestationStatement(raw);
    if (!parsed || !parsed.ok || parsed.statement.parentSnapshotId !== job.baseSnapshotId ||
        parsed.statement.dispatchedBaseSnapshotId !== job.baseSnapshotId || parsed.statement.snapshotId !== snapshot.id ||
        parsed.statement.jobId !== job.id || parsed.statement.agentId !== device.agentId) return false;
  }

  await tx.execute(seedSelectionLock(job, device.version));
  // A competing first checkpoint wins by opening the selection. A competing
  // fit leaves no series, so also fence on completed jobs since dispatch.
  const [parent] = await tx.execute<{id: string}>(sql`
    WITH active AS (
      SELECT * FROM backup_seed_series
      WHERE org_id = ${orgId} AND device_id = ${job.deviceId} AND config_id = ${job.configId}
        AND feature_link_id IS NOT DISTINCT FROM ${job.featureLinkId}
        AND backup_mode IS NOT DISTINCT FROM ${job.backupMode} AND closed_at IS NULL
      FOR UPDATE
    )
    SELECT b.id FROM backup_snapshots b
    JOIN backup_jobs j ON j.id = b.job_id AND j.org_id = b.org_id AND j.device_id = b.device_id AND j.config_id = b.config_id
    JOIN backup_snapshot_attestations a ON a.snapshot_db_id = b.id AND a.job_id = b.job_id
      AND a.org_id = b.org_id AND a.device_id = b.device_id AND a.storage_identity = b.storage_identity
      AND a.provider_snapshot_id = b.snapshot_id AND a.status = 'verified' AND a.manifest_sha256 = ${stamp.baseManifestSha256}
    JOIN backup_snapshot_id_reservations r ON r.snapshot_id = ${snapshot.id} AND r.current_job_id = ${job.id}
      AND r.org_id = b.org_id AND r.device_id = b.device_id AND r.config_id = b.config_id
      AND r.storage_identity = b.storage_identity AND r.source = 'server_minted'
      AND r.state IN ('reserved', 'sealing') AND r.published_snapshot_db_id IS NULL
    WHERE b.id = ${stamp.baseSnapshotDbId} AND b.org_id = ${orgId} AND b.device_id = ${job.deviceId}
      AND b.config_id = ${job.configId} AND b.storage_identity = ${job.storageIdentity}
      AND b.snapshot_id = ${job.baseSnapshotId} AND b.seed_dropped_at IS NULL
      AND (b.coverage_kind IS NULL OR (b.coverage_kind = 'selection_complete' AND b.seed_promoted_at IS NOT NULL))
      AND j.status IN ('completed', 'completed_with_errors')
      AND j.feature_link_id IS NOT DISTINCT FROM ${job.featureLinkId}
      AND j.backup_mode IS NOT DISTINCT FROM ${job.backupMode}
      AND NOT EXISTS (SELECT 1 FROM backup_snapshot_retirements t
        WHERE t.storage_identity = b.storage_identity AND t.snapshot_id = b.snapshot_id)
      AND NOT EXISTS (SELECT 1 FROM backup_jobs newer
        WHERE newer.org_id = b.org_id AND newer.device_id = b.device_id AND newer.config_id = b.config_id
          AND newer.feature_link_id IS NOT DISTINCT FROM j.feature_link_id
          AND newer.backup_mode IS NOT DISTINCT FROM j.backup_mode AND newer.id <> j.id
          AND newer.status IN ('completed', 'completed_with_errors')
          AND newer.completed_at >= ${stamp.dispatchedAt}::timestamptz)
      AND ${job.seedSeriesId ? sql`EXISTS (SELECT 1 FROM active s WHERE s.id = ${job.seedSeriesId}
        AND s.base_snapshot_db_id = b.id AND s.storage_identity = b.storage_identity
        AND s.layout_fingerprint = ${stamp.layoutFingerprint} AND s.filter_fingerprint = ${stamp.filterFingerprint}
        AND s.phase = 'reconciling' AND s.epoch = 0 AND s.next_ordinal = 1 AND s.pending_snapshot_db_id IS NULL)`
        : sql`NOT EXISTS (SELECT 1 FROM active)`}
    FOR SHARE OF b, a, r`);
  return parent?.id === stamp.baseSnapshotDbId;
}
