/**
 * SQL for writing `users.preferences` in one statement. Every expression reads
 * the row being updated, so writers to different keys do not overwrite each
 * other.
 */
import { sql, type SQL } from 'drizzle-orm';
import { DASHBOARD_GROUPS_PREFERENCE_KEY, MAX_DASHBOARD_GROUPS } from '@breeze/shared';
import { users } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';

export const MAX_PREFERENCES_BYTES = 64 * 1024;

/**
 * Top-level preference keys that only their own per-key routes write
 * (`routes/userListPreferences.ts`, `routes/userDashboardGroups.ts`).
 * `PATCH /users/me` drops them from its body.
 */
export const SERVER_OWNED_PREFERENCE_KEYS: ReadonlySet<string> = new Set(['lists', DASHBOARD_GROUPS_PREFERENCE_KEY]);

const stored = sql`(CASE WHEN jsonb_typeof(${users.preferences}) = 'object' THEN ${users.preferences} ELSE '{}'::jsonb END)`;
const storedLists = sql`(CASE WHEN jsonb_typeof(${stored} -> 'lists') = 'object' THEN ${stored} -> 'lists' ELSE '{}'::jsonb END)`;

/** The stored preferences with the top-level keys of `patch` replaced. */
export function mergedPreferences(patch: Record<string, unknown>): SQL {
  return sql`${stored} || ${JSON.stringify(patch)}::jsonb`;
}

/** The stored preferences with `lists[listId]` replaced by `value`. */
export function preferencesWithList(listId: string, value: unknown): SQL {
  return sql`${stored} || jsonb_build_object('lists', ${storedLists} || jsonb_build_object(${listId}::text, ${JSON.stringify(value)}::jsonb))`;
}

/** The stored preferences without `lists[listId]`. */
export function preferencesWithoutList(listId: string): SQL {
  return sql`${stored} || jsonb_build_object('lists', ${storedLists} - ${listId}::text)`;
}

/** WHERE condition: the preferences the statement would store are within the cap. */
export function preferencesWithinCap(next: SQL): SQL {
  return sql`octet_length((${next})::text) <= ${MAX_PREFERENCES_BYTES}`;
}

const storedDashboardGroups = sql`(${stored} -> 'dashboardGroups')`;
const storedDashboardGroupIdList = sql`(${storedDashboardGroups} -> 'groupIds')`;
/**
 * The stored `dashboardGroups.groupIds` when the stored value has the shape
 * `dashboardGroupsPreferenceSchema` accepts (exactly `v` 1 and `groupIds`, at
 * most MAX_DASHBOARD_GROUPS distinct ids), else an empty array: a value the read
 * route shows as empty is replaced, not extended.
 */
const storedDashboardGroupIds = sql`(CASE WHEN jsonb_typeof(${storedDashboardGroups}) = 'object'
    AND (SELECT array_agg(stored_key ORDER BY stored_key) FROM jsonb_object_keys(${storedDashboardGroups}) AS stored_key) = ARRAY['groupIds', 'v']::text[]
    AND ${storedDashboardGroups} -> 'v' = '1'::jsonb
    AND jsonb_typeof(${storedDashboardGroupIdList}) = 'array'
    AND jsonb_array_length(${storedDashboardGroupIdList}) <= ${MAX_DASHBOARD_GROUPS}
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(${storedDashboardGroupIdList}) AS stored_id(value)
       WHERE jsonb_typeof(stored_id.value) <> 'string' OR NOT (stored_id.value #>> '{}') ~* ${PG_UUID_REGEX.source}
    )
    AND (SELECT count(DISTINCT lower(stored_id.value #>> '{}')) FROM jsonb_array_elements(${storedDashboardGroupIdList}) AS stored_id(value))
      = jsonb_array_length(${storedDashboardGroupIdList})
  THEN ${storedDashboardGroupIdList} ELSE '[]'::jsonb END)`;

/**
 * The stored preferences with `dashboardGroups` replaced by `{ v: 1, groupIds }`,
 * where `groupIds` is the stored list in its order, without the `remove` ids,
 * with `add` appended when it is not already there. Ids are stored lower-cased.
 */
export function preferencesWithDashboardGroups({ add, remove }: { add?: string; remove: readonly string[] }): SQL {
  const removed = JSON.stringify(remove.map((id) => id.toLowerCase()));
  // The added id takes a position after every stored one; when it is already
  // stored, `min` keeps the stored position.
  const added = add === undefined
    ? sql``
    : sql`UNION ALL SELECT ${add.toLowerCase()}::text, ${Number.MAX_SAFE_INTEGER}::bigint`;
  const groupIds = sql`(SELECT COALESCE(jsonb_agg(to_jsonb(next_id.id) ORDER BY next_id.position), '[]'::jsonb)
    FROM (
      SELECT candidate.id, min(candidate.position) AS position
        FROM (
          SELECT lower(stored_id.value #>> '{}') AS id, stored_id.position
            FROM jsonb_array_elements(${storedDashboardGroupIds}) WITH ORDINALITY AS stored_id(value, position)
          ${added}
        ) AS candidate
       WHERE candidate.id NOT IN (SELECT jsonb_array_elements_text(${removed}::jsonb))
       GROUP BY candidate.id
    ) AS next_id)`;
  return sql`${stored} || jsonb_build_object('dashboardGroups', jsonb_build_object('v', 1, 'groupIds', ${groupIds}))`;
}

/** WHERE condition: the `dashboardGroups` the statement would store holds at most MAX_DASHBOARD_GROUPS ids. */
export function dashboardGroupsWithinCap(next: SQL): SQL {
  return sql`jsonb_array_length((${next}) -> 'dashboardGroups' -> 'groupIds') <= ${MAX_DASHBOARD_GROUPS}`;
}
