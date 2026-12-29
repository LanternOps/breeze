/**
 * Ordering the list by a value read for many devices at once (feature #13852
 * W6a3).
 *
 * A projection's sort value can be an aggregate over many rows of a device.
 * Such a key is one statement over the matching devices (`list_candidates`)
 * that reads only the rows the key needs and groups them by device
 * (`list_keys`); the projection's own lateral runs for the page's rows only.
 *
 * `list_keys` holds one row per candidate, also for a device with no rows to
 * aggregate, so it neither widens nor narrows the list.
 */
import { sql, type SQL } from 'drizzle-orm';
import { devices } from '../../db/schema';

/** The matching agent devices: `id`, `org_id`, `last_patch_scan_at` (a value of the patch scan sorts, so they need not read the devices again). */
export const LIST_CANDIDATES = 'list_candidates';
/** One row per candidate: `id`, `sort_value`. */
export const LIST_KEYS = 'list_keys';

export const listKeyId = (): SQL => sql.raw(`${LIST_KEYS}.id`);
export const listKeyValue = (): SQL => sql.raw(`${LIST_KEYS}.sort_value`);

/**
 * The two CTEs, for a `WITH` list. `where` is the list's whole agent WHERE
 * (scope, exclusions, filter, search), evaluated once; `keys` selects
 * `id, sort_value` from `list_candidates`.
 */
export function candidateKeysCtes(where: SQL, keys: SQL): SQL {
  return sql`${sql.raw(LIST_CANDIDATES)} AS MATERIALIZED (
      SELECT ${devices.id} AS id, ${devices.orgId} AS org_id, ${devices.lastPatchScanAt} AS last_patch_scan_at FROM ${devices} WHERE ${where}
    ),
    ${sql.raw(LIST_KEYS)} AS (${keys})`;
}
