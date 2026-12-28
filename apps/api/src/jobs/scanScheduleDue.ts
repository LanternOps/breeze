import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * Whether a baseline's stored `scan_schedule` is switched on and due at `now`.
 *
 * A value that is not of its field's type reads as absent: `enabled` as the
 * default, `nextScanAt` as due (the scan then stores the next one). Hence the
 * test before each cast.
 */
export function scanScheduleDue(schedule: SQLWrapper, { enabledByDefault, now }: { enabledByDefault: boolean; now: Date }): SQL {
  const enabled = sql`${schedule}->>'enabled'`;
  const nextScanAt = sql`${schedule}->>'nextScanAt'`;
  return sql`(COALESCE(CASE WHEN pg_input_is_valid(${enabled}, 'boolean') THEN (${enabled})::boolean END, ${enabledByDefault}::boolean)
    AND COALESCE(CASE WHEN pg_input_is_valid(${nextScanAt}, 'timestamptz') THEN (${nextScanAt})::timestamptz <= ${now.toISOString()}::timestamptz END, true))`;
}
