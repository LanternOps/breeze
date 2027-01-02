import { sql } from 'drizzle-orm';
import { STALE_BACKUP_REAP_MARKER } from '../db/schema';

export function deferredSlice(result: unknown) {
  const reason = (result as {seedStopReason?: unknown} | null)?.seedStopReason;
  return reason === 'deferred_for_update' || reason === 'deferred_for_reboot';
}

export function emptySlice(result: unknown) {
  return (result as {emptySlice?: unknown} | null)?.emptySlice === true;
}

// Filter before ranking or limiting job history. The series owns escalation
// for repeated empties. Refusals may retain an untrusted deferral in seed_result.
// Require the open series, not only the dispatch stamp: routine runs on a
// seed-capable device are stamped without one, and nothing else would escalate
// failures that their agent reports as deferrals.
export function intentionalSeedStop(alias: 'backup_jobs' | 'bj' | 'j' = 'backup_jobs') {
  const job = sql.identifier(alias);
  return sql<boolean>`(
    ${job}.seed_series_id IS NOT NULL
    AND ${job}.seed_ordinal IS NOT NULL
    AND ${job}.status IN ('failed', 'cancelled')
    AND coalesce(${job}.error_log, '') NOT IN ('seed_result_missing', 'seed_result_mismatch', 'seed_snapshot_dropped')
    AND ${job}.seed_result->>'autoRefusal' IS NULL
    AND ${job}.seed_result->>'seedCoverageKind' IS NULL
    AND coalesce(${job}.error_log, '') NOT LIKE ${`%${STALE_BACKUP_REAP_MARKER}%`}
    AND coalesce(${job}.seed_result->>'seedStopReason', '') NOT IN ('disk_full', 'base_unavailable')
    AND coalesce(
      ${job}.seed_result->'emptySlice' = 'true'::jsonb
      OR ${job}.seed_result->>'seedStopReason' IN ('deferred_for_update', 'deferred_for_reboot'),
      false
    )
  )`;
}
