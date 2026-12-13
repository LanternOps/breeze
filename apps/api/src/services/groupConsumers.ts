/**
 * What runs on a device group (#13824, contract C7): the configuration-policy
 * assignments that target it, the standalone automations whose stored target
 * names it, and the flows whose live publication names it. A save that moves
 * a group into or out of review lists them, so the person confirming the
 * change sees what it affects.
 *
 * Reads run in the caller's DB access context, so the list holds what the
 * caller may see. A stored document names a group by its id; the id is a
 * uuid, so a text match on it finds exactly the documents that name it.
 */
import { sql } from 'drizzle-orm';
import type { GroupConsumer } from '@breeze/shared';
import { db } from '../db';

/** The first `limit` consumers of the group (by kind, then name) and how many there are. */
export async function listGroupExecutionConsumers(
  groupId: string,
  limit = 50,
): Promise<{ consumers: GroupConsumer[]; total: number }> {
  const needle = `%${groupId.toLowerCase()}%`;
  const rows = Array.from(await db.execute<{ kind: GroupConsumer['kind']; id: string; name: string; org_id: string | null; total: number }>(sql`
    WITH consumers AS (
      SELECT DISTINCT 'policy_assignment'::text AS kind, cp.id, cp.name, cp.org_id
        FROM config_policy_assignments a
        JOIN configuration_policies cp ON cp.id = a.config_policy_id
       WHERE a.level = 'device_group' AND a.target_id = ${groupId}::uuid
      UNION ALL
      SELECT 'automation', au.id, au.name, au.org_id
        FROM automations au
       WHERE au.retired_at IS NULL
         AND (lower(au.conditions::text) LIKE ${needle} OR lower(au.actions::text) LIKE ${needle} OR lower(au.trigger::text) LIKE ${needle})
      UNION ALL
      SELECT 'flow', f.id, f.name, f.org_id
        FROM flows f
        JOIN flow_versions v ON v.flow_id = f.id AND v.publication_seq = f.enabled_publication_seq
       WHERE lower(v.definition::text) LIKE ${needle}
    )
    SELECT kind, id, name, org_id, count(*) OVER ()::int AS total
      FROM consumers
     ORDER BY kind, name, id
     LIMIT ${limit}
  `));
  return {
    consumers: rows.map((row) => ({ kind: row.kind, id: row.id, name: row.name, orgId: row.org_id })),
    total: rows[0]?.total ?? 0,
  };
}
