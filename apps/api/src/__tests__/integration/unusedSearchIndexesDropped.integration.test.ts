/**
 * Under forced RLS, breeze_app cannot use a GIN index for ILIKE or `@@` (neither
 * is leakproof), so these four only cost writes. That search still returns the
 * right rows is covered by logReadSiteScope and softwareInventoryNameSiteScope.
 */
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { getTestDb } from './setup';

it('the migrated database has none of the four search indexes', async () => {
  const rows = await getTestDb().execute(sql`
    SELECT indexname FROM pg_indexes
    WHERE indexname IN (
      'device_event_logs_search_vector_idx',
      'device_event_logs_message_trgm_idx',
      'device_event_logs_source_trgm_idx',
      'software_inventory_name_trgm_idx'
    )`);
  expect(Array.from(rows)).toEqual([]);
});
