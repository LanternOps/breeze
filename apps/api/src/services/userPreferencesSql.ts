/**
 * SQL for writing `users.preferences` in one statement. Every expression reads
 * the row being updated, so writers to different keys do not overwrite each
 * other.
 */
import { sql, type SQL } from 'drizzle-orm';
import { users } from '../db/schema';

export const MAX_PREFERENCES_BYTES = 64 * 1024;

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
