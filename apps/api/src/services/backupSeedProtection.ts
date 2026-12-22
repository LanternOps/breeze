import { sql, type SQL } from 'drizzle-orm';
import { backupSnapshots } from '../db/schema/backup';

export const PRIVATE_CHECKPOINT = {
  code: 'private_checkpoint',
  error: 'This backup is still in progress. Choose the previous complete backup or wait for this one to finish.',
} as const;

type Snapshot = { coverageKind?: string | null; metadata?: unknown };

// A series can disappear on a device move. Visibility travels with the snapshot.
export function isPrivateCheckpoint(): SQL<boolean>;
export function isPrivateCheckpoint(row: Snapshot): boolean;
export function isPrivateCheckpoint(row?: Snapshot) {
  if (row) return row.coverageKind === 'seed_checkpoint'
    && (row.metadata as Record<string, unknown> | null)?.privateSeedCheckpoint === true;
  return sql<boolean>`coalesce(${backupSnapshots.coverageKind} = 'seed_checkpoint'
    and ${backupSnapshots.metadata}->'privateSeedCheckpoint' = 'true'::jsonb, false)`;
}

// The first published job survives retirement of its checkpoint. Restarting
// changes the series responsible for replacing the base, never the job’s
// original provider id or storage identity.
const owner = sql`coalesce((pin.seed_result->>'protectedSeriesId')::uuid, pin.seed_series_id)`;
const origin = sql`pin.seed_ordinal = 1 and pin.status = 'checkpointed' and pin.base_snapshot_id is not null`;

export function privateSeriesQuery(seriesId: string, orgId: string, deviceId: string) {
  return sql`select exists (select 1 from backup_jobs pin
    where pin.org_id = ${orgId} and pin.device_id = ${deviceId} and ${origin}
      and ${owner} = ${seriesId}) as "privateSeries"`;
}

type Scope = {snapshotId: string} | {orgId: SQL; deviceId: SQL; seriesId?: string};

// Retirement already holds the candidate FOR UPDATE. Only skip locks on
// proof of replacement, never on the pin itself. A busy successor or a
// concurrent restart therefore defers deletion until a later pass.
export function protectedBaseQuery(scope: Scope) {
  const retiring = 'snapshotId' in scope;
  const filter = retiring ? sql`base.id = ${scope.snapshotId}` : sql`
    pin.org_id = ${scope.orgId} and pin.device_id = ${scope.deviceId}
    and ${scope.seriesId ? sql`${owner} = ${scope.seriesId}` : sql`pin.seed_series_id is not null`}`;
  return sql`select base.timestamp at time zone 'UTC' as "protectedAt"
    from backup_jobs pin
    join backup_snapshots base on base.snapshot_id = pin.base_snapshot_id
      and base.storage_identity = pin.storage_identity and base.org_id = pin.org_id
      and base.device_id = pin.device_id and base.config_id = pin.config_id
    join backup_jobs original on original.id = base.job_id
      and original.org_id = pin.org_id and original.device_id = pin.device_id and original.config_id = pin.config_id
      and original.feature_link_id is not distinct from pin.feature_link_id
      and original.backup_mode is not distinct from pin.backup_mode
    where ${filter} and ${origin} and base.coverage_kind is distinct from 'seed_checkpoint'
      and not exists (
        select 1 from backup_seed_series series
        join backup_jobs replacement on replacement.org_id = series.org_id and replacement.device_id = series.device_id
          and replacement.config_id = series.config_id
          and replacement.feature_link_id is not distinct from series.feature_link_id
          and replacement.backup_mode is not distinct from series.backup_mode
        join backup_snapshots successor on successor.job_id = replacement.id
          and successor.org_id = series.org_id and successor.device_id = series.device_id
          and successor.config_id = series.config_id and successor.storage_identity = series.storage_identity
        join backup_snapshot_attestations proof on proof.snapshot_db_id = successor.id
          and proof.job_id = replacement.id and proof.org_id = series.org_id and proof.device_id = series.device_id
          and proof.provider_snapshot_id = successor.snapshot_id and proof.storage_identity = successor.storage_identity
        where series.id = ${owner} and series.org_id = pin.org_id and series.device_id = pin.device_id
          and series.config_id = pin.config_id and series.feature_link_id is not distinct from pin.feature_link_id
          and series.backup_mode is not distinct from pin.backup_mode
          and (series.storage_identity = pin.storage_identity or pin.seed_result->>'protectedSeriesId' = series.id::text)
          and series.closed_at is not null and series.close_reason is distinct from 'layout_changed'
          and successor.id <> base.id and successor.seed_dropped_at is null
          and replacement.status in ('completed', 'completed_with_errors')
          and ((successor.coverage_kind is null and replacement.completed_at >= series.created_at)
            or (successor.coverage_kind = 'selection_complete' and successor.seed_promoted_at is not null
              and successor.seed_series_id = series.id and series.base_snapshot_db_id = successor.id))
          and successor.integrity_status = 'attested' and proof.status = 'verified'
          and proof.verification_mode = 'server_fetched' and proof.key_layout = 'legacy_flat'
          and proof.manifest_key = 'snapshots/' || successor.snapshot_id || '/manifest.json'
          and successor.file_index_status = 'complete' and successor.file_index_manifest_sha256 = proof.manifest_sha256
          and ((successor.key_layout = 'legacy_flat' and successor.key_prefix is null)
            or (successor.key_layout = 'prefixed_flat' and length(successor.key_prefix) between 1 and 256
              and successor.key_prefix ~ '^[A-Za-z0-9!_.*''()/-]+$'
              and successor.key_prefix !~* '(^|/)(|[.]|[.][.]|snapshots)(/|$)'))
          ${retiring ? sql`for share of series, successor, replacement, proof skip locked` : sql``}
      )
    order by base.timestamp, base.id limit 1`;
}

// Several policies can be seeding on the same device. Report the oldest
// protected restore point until every selection has caught up.
export function protectedBackupTime(table: 'devices' | 'backup_jobs') {
  const orgId = table === 'devices' ? sql`devices.org_id` : sql`backup_jobs.org_id`;
  const deviceId = table === 'devices' ? sql`devices.id` : sql`backup_jobs.device_id`;
  return sql<Date | string | null>`(${protectedBaseQuery({orgId, deviceId})})`;
}
