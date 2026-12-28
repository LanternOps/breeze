import { sql, type SQL } from 'drizzle-orm';
import { backupSnapshots, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema/backup';
import { keptAsNewestCompleteSql } from './backupSelection';

export const PRIVATE_CHECKPOINT = {
  code: 'private_checkpoint',
  error: 'This checkpoint contains only part of a backup and cannot be restored. Choose a complete backup.',
} as const;

type Snapshot = { coverageKind?: string | null; metadata?: unknown };

const COMPLETE_JOB_STATUSES = ['completed', 'completed_with_errors'] as const;

type Complete = {
  jobStatus: string | null; coverageKind?: string | null; seedPromotedAt?: Date | null; seedDroppedAt?: Date | null;
};

/**
 * One rule for "a complete backup that a later run may build on and that may
 * replace an older one". Keep the row and SQL forms together.
 *
 * An ordinary `partial` run lists only what it could read, so an older complete
 * backup is the better base. The closing backup of a series can be `partial`
 * too, but it is merged over the previous part: a file it could not read keeps
 * its earlier entry, with the size, time and checksum of that earlier content,
 * and the next run reads the file again when those no longer match. A file it
 * never had is not in it and is uploaded. It therefore holds everything the
 * series covered, and nothing before it is more complete.
 */
export function isCompleteBackup({jobStatus, coverageKind, seedPromotedAt, seedDroppedAt}: Complete): boolean {
  if (seedDroppedAt || !jobStatus) return false;
  if (!coverageKind) return (COMPLETE_JOB_STATUSES as readonly string[]).includes(jobStatus);
  return coverageKind === 'selection_complete' && !!seedPromotedAt &&
    (RESTORABLE_BACKUP_JOB_STATUSES as readonly string[]).includes(jobStatus);
}

export function completeBackupSql(snapshotAlias = 'backup_snapshots', jobAlias = 'backup_jobs') {
  const snapshot = sql.identifier(snapshotAlias);
  const job = sql.identifier(jobAlias);
  return sql<boolean>`(${snapshot}.seed_dropped_at is null and (
    (${snapshot}.coverage_kind is null and ${job}.status in ${COMPLETE_JOB_STATUSES})
    or (${snapshot}.coverage_kind = 'selection_complete' and ${snapshot}.seed_promoted_at is not null
      and ${job}.status in ${RESTORABLE_BACKUP_JOB_STATUSES})
  ))`;
}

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

// Same binding as evaluateRestoreIntegrity, including the logical layout
// of an attestation over a prefixed physical root.
const completeSnapshot = sql`backup_snapshots successor
  join backup_jobs replacement on replacement.id = successor.job_id
    and replacement.org_id = successor.org_id and replacement.device_id = successor.device_id
    and replacement.config_id = successor.config_id and replacement.storage_identity = successor.storage_identity
  join backup_snapshot_attestations proof on proof.snapshot_db_id = successor.id
    and proof.job_id = replacement.id and proof.org_id = successor.org_id and proof.device_id = successor.device_id
    and proof.provider_snapshot_id = successor.snapshot_id and proof.storage_identity = successor.storage_identity`;

const verified = () => sql`${completeBackupSql('successor', 'replacement')}
  and successor.integrity_status = 'attested' and proof.status = 'verified'
  and proof.verification_mode = 'server_fetched' and proof.key_layout = 'legacy_flat'
  and proof.manifest_key = 'snapshots/' || successor.snapshot_id || '/manifest.json'
  and ((successor.key_layout = 'legacy_flat' and successor.key_prefix is null)
    or (successor.key_layout = 'prefixed_flat' and length(successor.key_prefix) between 1 and 256
      and successor.key_prefix ~ '^[A-Za-z0-9!_.*''()/-]+$'
      and successor.key_prefix !~* '(^|/)(|[.]|[.][.]|snapshots)(/|$)'))`;

// History follows the original series even after protection transfers.
// Keep membership independent of the outer job so the planner can hash it once.
export function laterCheckpointSql() {
  return sql<boolean>`(backup_jobs.status = 'checkpointed' and backup_jobs.seed_series_id is not null
    and backup_jobs.seed_series_id in (select pin.seed_series_id from backup_jobs pin
      where pin.seed_series_id is not null and ${origin}))`;
}

export const laterSeriesOwners = sql`select pin.org_id, pin.device_id,
    coalesce(pin.seed_result->>'protectedSeriesId', pin.seed_series_id::text)
  from backup_jobs pin where pin.seed_series_id is not null and ${origin}`;

// Final parts already have a completed job. Keep first backups and ordinary
// one-run completions on their existing path, regardless of verification.
export function unpromotedPartSql(alias: 'backup_jobs' | 'bj' = 'backup_jobs') {
  const job = sql.identifier(alias);
  return sql<boolean>`(${job}.status in ${RESTORABLE_BACKUP_JOB_STATUSES} and ${job}.id in (
    select part.job_id from backup_snapshots part
    where part.seed_series_id is not null and part.coverage_kind = 'selection_complete'
      and part.seed_promoted_at is null
      and (part.org_id, part.device_id, part.seed_series_id::text) in (${laterSeriesOwners})
  ))`;
}

const usableBase = sql`base.coverage_kind is distinct from 'seed_checkpoint'
  and base.seed_dropped_at is null and base.integrity_status <> 'attestation_failed'`;
const sameSelection = sql`successor.org_id = backup_seed_series.org_id and successor.device_id = backup_seed_series.device_id
  and successor.config_id = backup_seed_series.config_id and successor.storage_identity = backup_seed_series.storage_identity
  and replacement.feature_link_id is not distinct from backup_seed_series.feature_link_id
  and replacement.backup_mode is not distinct from backup_seed_series.backup_mode`;

// The original parent was verified before dispatch.
// A device may have several selections, each with its own restore point.
export function selectionRestorePointAt(later: SQL<boolean>) {
  return sql<Date | null>`case when ${later} then greatest((
    select max(base.timestamp)
    from backup_seed_series history
    cross join lateral (
      select pin.base_snapshot_id, pin.storage_identity, pin.config_id
      from backup_jobs pin
      where pin.seed_series_id = history.id and pin.org_id = history.org_id and pin.device_id = history.device_id
        and ${origin} and ${owner} = backup_seed_series.id
      offset 0
    ) first_part
    join backup_snapshots base on base.snapshot_id = first_part.base_snapshot_id
      and base.org_id = history.org_id and base.device_id = history.device_id
      and base.config_id = first_part.config_id and base.storage_identity = first_part.storage_identity
    where history.org_id = backup_seed_series.org_id and history.device_id = backup_seed_series.device_id
      and ${usableBase}
  ), (
    select max(successor.timestamp) from ${completeSnapshot}
    where ${sameSelection} and ${verified()}
  )) at time zone 'UTC' end`.mapWith(value => new Date(value));
}

// The organization list needs the same two sources, grouped once per selection.
// Keep series with no usable restore point so they still display as later backups.
export function openSeriesRestorePoints(orgId: string, later: SQL<boolean>) {
  return sql`(
    with active as (
      select id, org_id, device_id, config_id, storage_identity, feature_link_id, backup_mode
      from backup_seed_series where org_id = ${orgId} and closed_at is null and ${later}
    ), candidates as (
      select active.id, base.timestamp from active
      join backup_jobs pin on pin.org_id = active.org_id and pin.device_id = active.device_id
        and pin.seed_series_id is not null and ${origin} and ${owner} = active.id
      join backup_snapshots base on base.snapshot_id = pin.base_snapshot_id
        and base.org_id = pin.org_id and base.device_id = pin.device_id
        and base.config_id = pin.config_id and base.storage_identity = pin.storage_identity
      where ${usableBase}
      union all
      select backup_seed_series.id, successor.timestamp from ${completeSnapshot}
      join active backup_seed_series on ${sameSelection}
      where ${verified()}
    )
    select active.id, max(candidates.timestamp) at time zone 'UTC' as restore_at
    from active left join candidates using (id) group by active.id
  ) points`;
}

type Scope = {snapshotId: string} | {orgId: SQL; deviceId: SQL; seriesId: string}
  | {orgId: string; snapshotIds: string[]};

// Retirement already holds the candidate FOR UPDATE. Only skip locks on
// proof of replacement, never on the pin itself. A busy successor or a
// concurrent restart therefore defers deletion until a later pass.
export function protectedBaseQuery(scope: Scope) {
  const retiring = 'snapshotId' in scope;
  const listing = 'snapshotIds' in scope;
  const filter = retiring ? sql`base.id = ${scope.snapshotId}`
    : listing ? sql`base.org_id = ${scope.orgId} and base.id = any(${sql.param(scope.snapshotIds)}::uuid[])`
    : sql`pin.org_id = ${scope.orgId} and pin.device_id = ${scope.deviceId} and ${owner} = ${scope.seriesId}`;
  // A missing owner is different from a locked one. Link deletion and a
  // device move detach the series while leaving the original job in place.
  const owns = sql`series.id = ${owner} and series.org_id = pin.org_id and series.device_id = pin.device_id`;
  return sql`select base.id, base.timestamp at time zone 'UTC' as "protectedAt",
      coalesce(started.opened_at, pin.created_at at time zone 'UTC') as "protectedSince"
    from backup_jobs pin
    join backup_snapshots base on base.snapshot_id = pin.base_snapshot_id
      and base.storage_identity = pin.storage_identity and base.org_id = pin.org_id
      and base.device_id = pin.device_id and base.config_id = pin.config_id
    join backup_jobs original on original.id = base.job_id
      and original.org_id = pin.org_id and original.device_id = pin.device_id and original.config_id = pin.config_id
      and original.feature_link_id is not distinct from pin.feature_link_id
      and original.backup_mode is not distinct from pin.backup_mode
    left join backup_seed_series started on started.id = ${owner}
      and started.org_id = pin.org_id and started.device_id = pin.device_id
    where ${filter} and ${origin} and base.coverage_kind is distinct from 'seed_checkpoint'
      and not exists (
        select 1 from ${completeSnapshot}
        where successor.org_id = pin.org_id and successor.device_id = pin.device_id
          and replacement.backup_mode is not distinct from pin.backup_mode
          and successor.timestamp > base.timestamp and ${verified()} and not ${keptAsNewestCompleteSql('successor')}
          and (
            not exists (select 1 from backup_seed_series series where ${owns})
            or exists (
              select 1 from backup_seed_series series
              where ${owns} and series.closed_at is not null
                and (series.close_reason = 'policy_changed' or (
                  series.close_reason is distinct from 'layout_changed'
                  and series.close_reason is distinct from 'selection_changed'
                  and series.config_id = pin.config_id and series.feature_link_id is not distinct from pin.feature_link_id
                  and series.backup_mode is not distinct from pin.backup_mode
                  and (series.storage_identity = pin.storage_identity or pin.seed_result->>'protectedSeriesId' = series.id::text
                    or (series.close_reason = 'selection_complete' and series.base_snapshot_db_id = successor.id))
                  and successor.config_id = series.config_id and successor.storage_identity = series.storage_identity
                  and replacement.feature_link_id is not distinct from series.feature_link_id
                  and ((successor.coverage_kind is null and replacement.completed_at >= series.created_at)
                    or (successor.coverage_kind = 'selection_complete' and successor.seed_series_id = series.id
                      and series.base_snapshot_db_id = successor.id))
                  and ((successor.file_index_status = 'complete' and successor.file_index_manifest_sha256 = proof.manifest_sha256)
                    or (series.closed_at <= now() - interval '7 days' and successor.file_index_status <> 'complete'
                      and coalesce(successor.file_index_manifest_sha256, proof.manifest_sha256) = proof.manifest_sha256
                      and split_part(coalesce(successor.file_index_error, ''), ':', 1)
                        not in ('manifest_differs_from_attestation', 'attestation_failed')))
                ))
              ${retiring ? sql`for share of series skip locked` : sql``}
            )
          )
          ${retiring ? sql`for share of successor, replacement, proof skip locked` : sql``}
      )
    order by base.timestamp, base.id, "protectedSince" desc ${listing ? sql`` : sql`limit 1`}`;
}
