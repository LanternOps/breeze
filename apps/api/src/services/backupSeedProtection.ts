import { sql, type SQL } from 'drizzle-orm';
import { backupSnapshots } from '../db/schema/backup';

export const PRIVATE_CHECKPOINT = {
  code: 'private_checkpoint',
  error: 'This checkpoint contains only part of a backup and cannot be restored. Choose a complete backup.',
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

// Same binding as evaluateRestoreIntegrity, including the logical layout
// of an attestation over a prefixed physical root.
const completeSnapshot = sql`backup_snapshots successor
  join backup_jobs replacement on replacement.id = successor.job_id
    and replacement.org_id = successor.org_id and replacement.device_id = successor.device_id
    and replacement.config_id = successor.config_id and replacement.storage_identity = successor.storage_identity
  join backup_snapshot_attestations proof on proof.snapshot_db_id = successor.id
    and proof.job_id = replacement.id and proof.org_id = successor.org_id and proof.device_id = successor.device_id
    and proof.provider_snapshot_id = successor.snapshot_id and proof.storage_identity = successor.storage_identity`;

const verified = sql`successor.seed_dropped_at is null
  and replacement.status in ('completed', 'completed_with_errors')
  and (successor.coverage_kind is null
    or (successor.coverage_kind = 'selection_complete' and successor.seed_promoted_at is not null))
  and successor.integrity_status = 'attested' and proof.status = 'verified'
  and proof.verification_mode = 'server_fetched' and proof.key_layout = 'legacy_flat'
  and proof.manifest_key = 'snapshots/' || successor.snapshot_id || '/manifest.json'
  and ((successor.key_layout = 'legacy_flat' and successor.key_prefix is null)
    or (successor.key_layout = 'prefixed_flat' and length(successor.key_prefix) between 1 and 256
      and successor.key_prefix ~ '^[A-Za-z0-9!_.*''()/-]+$'
      and successor.key_prefix !~* '(^|/)(|[.]|[.][.]|snapshots)(/|$)'))`;

// History follows the original series even after protection transfers. Only
// checkpoint rows need the indexed ordinal-one lookup.
export function laterCheckpointSql() {
  return sql<boolean>`case when backup_jobs.status = 'checkpointed' and backup_jobs.seed_series_id is not null
    then exists (
      select 1 from backup_seed_series history
      cross join lateral (
        select 1 from backup_jobs pin
        where pin.seed_series_id = history.id and pin.org_id = history.org_id
          and pin.device_id = history.device_id and ${origin}
        limit 1
      ) first_part
      where history.id = backup_jobs.seed_series_id and history.org_id = backup_jobs.org_id
        and history.device_id = backup_jobs.device_id
    ) else false end`;
}

// As in protectedBackupTime the original parent was verified before dispatch.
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
      and base.coverage_kind is distinct from 'seed_checkpoint'
      and base.seed_dropped_at is null and base.integrity_status <> 'attestation_failed'
  ), (
    select max(successor.timestamp) from ${completeSnapshot}
    where successor.org_id = backup_seed_series.org_id and successor.device_id = backup_seed_series.device_id
      and successor.config_id = backup_seed_series.config_id and successor.storage_identity = backup_seed_series.storage_identity
      and replacement.feature_link_id is not distinct from backup_seed_series.feature_link_id
      and replacement.backup_mode is not distinct from backup_seed_series.backup_mode
      and ${verified}
  )) at time zone 'UTC' end`.mapWith(value => new Date(value));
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
          and successor.timestamp > base.timestamp and ${verified}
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

// Device-wide readers follow verified captures even across a change of policy.
// Keep modes separate: an image cannot make an overdue file backup current.
// An ordinal-one base was verified before dispatch. It participates like any
// other capture, including while its successor's file list is being rebuilt.
export function protectedBackupTime(scope: 'devices' | 'backup_jobs' | {orgId: string; deviceId: string}) {
  const orgId = typeof scope === 'object' ? sql`${scope.orgId}::uuid`
    : scope === 'devices' ? sql`devices.org_id` : sql`backup_jobs.org_id`;
  const deviceId = typeof scope === 'object' ? sql`${scope.deviceId}::uuid`
    : scope === 'devices' ? sql`devices.id` : sql`backup_jobs.device_id`;
  // The status filter alone can scan the entire job history under RLS.
  // Keep the indexed series lookup parameterized even on a fleet page.
  // Use the original series id for that lookup, then follow any transfer.
  // Only file backups can create a series. Older jobs have no explicit
  // mode. A profile can replace files with another mode, or keep both.
  const history = sql`history.org_id = ${orgId} and history.device_id = ${deviceId}`;
  // A former selection can still be waiting for verification. Follow the
  // resolver's explicit, legacy and org-default destinations for linked jobs.
  // If the destination is unknown, keep the current series' protection.
  const currentDestination = sql`coalesce(current_settings.destination_config_id,
    case when current_settings.backup_profile_id is null then link.feature_policy_id end,
    (select d.id from backup_configs d where d.org_id = series.org_id and d.is_default and d.is_active),
    series.config_id)`;
  return sql<Date | string | null>`case when exists (
    select 1 from backup_seed_series history where ${history} and history.closed_at is null
  ) then (select min(greatest(modes.base_time, (
      select max(successor.timestamp) from ${completeSnapshot}
      left join config_policy_backup_settings settings on settings.feature_link_id = replacement.feature_link_id
      left join backup_profiles profile on profile.id = settings.backup_profile_id
      where successor.org_id = ${orgId} and successor.device_id = ${deviceId}
        and (replacement.backup_mode = coalesce(modes.backup_mode, 'file')
          or (profile.id is not null
            and coalesce(profile.selections->(coalesce(modes.backup_mode::text, 'file'))->'enabled', 'false'::jsonb) <> 'true'::jsonb
            and profile.selections->(replacement.backup_mode::text)->'enabled' = 'true'::jsonb)
          or (settings.backup_profile_id is null and replacement.backup_mode is null)
          or (modes.backup_mode is null and modes.feature_link_id is null and replacement.feature_link_id is null))
        and (replacement.feature_link_id is not null or modes.feature_link_id is null)
        and (settings.destination_config_id is null or successor.config_id = settings.destination_config_id)
        and (replacement.feature_link_id is distinct from modes.feature_link_id
          or successor.config_id is distinct from modes.config_id
          or successor.storage_identity = modes.storage_identity
          or (successor.storage_identity like 's3::%' and exists (
            select 1 from backup_configs destination
            where destination.id = successor.config_id and destination.org_id = successor.org_id
              and destination.provider = 's3'
          )))
        and ${verified}
    ))) at time zone 'UTC'
    from (
      select first_part.backup_mode, first_part.feature_link_id, first_part.config_id,
        coalesce(series.storage_identity, first_part.storage_identity) as storage_identity, max(base.timestamp) as base_time
      from backup_seed_series history
      cross join lateral (
        select pin.backup_mode, pin.feature_link_id, pin.config_id, pin.storage_identity,
          pin.base_snapshot_id, ${owner} as owner_id
        from backup_jobs pin
        where pin.seed_series_id = history.id and pin.seed_series_id is not null
          and pin.org_id = history.org_id and pin.device_id = history.device_id and ${origin}
        offset 0
      ) first_part
      join backup_seed_series series on series.id = first_part.owner_id
        and series.org_id = history.org_id and series.device_id = history.device_id and series.closed_at is null
      left join config_policy_feature_links link on link.id = series.feature_link_id
      left join config_policy_backup_settings current_settings on current_settings.feature_link_id = series.feature_link_id
      left join backup_profiles current_profile on current_profile.id = current_settings.backup_profile_id
      left join backup_snapshots base on base.snapshot_id = first_part.base_snapshot_id
        and base.org_id = history.org_id and base.device_id = history.device_id and base.config_id = first_part.config_id
        and base.storage_identity = first_part.storage_identity and base.coverage_kind is distinct from 'seed_checkpoint'
        and base.seed_dropped_at is null and base.integrity_status <> 'attestation_failed'
      where ${history}
        and (series.feature_link_id is null or ${currentDestination} = series.config_id)
        and (current_settings.id is null or case when current_settings.backup_profile_id is null
          then current_settings.backup_mode = coalesce(series.backup_mode, 'file')
          else current_profile.selections->(coalesce(series.backup_mode::text, 'file'))->'enabled' = 'true'::jsonb end)
      group by first_part.backup_mode, first_part.feature_link_id, first_part.config_id,
        coalesce(series.storage_identity, first_part.storage_identity)
    ) modes) end`;
}
