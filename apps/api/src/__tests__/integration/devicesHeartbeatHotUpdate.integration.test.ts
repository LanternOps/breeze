/**
 * A heartbeat's write to `devices` must be a HOT update (#5020). One index that
 * contains `last_seen_at`, as a key, in an expression or in its predicate, makes
 * every heartbeat write into all the indexes on `devices` again.
 *
 * `pg_stat_xact_user_tables` counts inside the transaction, so the result does
 * not depend on a statistics flush or on autovacuum.
 */
import './setup';
import { getTestDb } from './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createOrganization, createPartner, createSite } from './db-utils';

const BEATS = 30;

describe('devices heartbeat writes are HOT updates (#5020)', () => {
  it('no index on devices contains last_seen_at, and pages keep room for the update', async () => {
    const db = getTestDb();
    const indexes = await db.execute<{ def: string }>(sql`
      SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indrelid = 'public.devices'::regclass`);
    const defs = Array.from(indexes, (row) => row.def);
    expect(defs.length).toBeGreaterThan(0);
    expect(defs.filter((def) => def.includes('last_seen_at'))).toEqual([]);

    const [table] = await db.execute<{ reloptions: string[] | null }>(sql`
      SELECT reloptions FROM pg_class WHERE oid = 'public.devices'::regclass`);
    expect(table?.reloptions).toContain('fillfactor=75');
  });

  it('every steady heartbeat write is counted in n_tup_hot_upd', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });

    await getTestDb().transaction(async (tx) => {
      const counts = async () => {
        const [row] = await tx.execute<{ updated: number; hot: number }>(sql`
          SELECT n_tup_upd::int AS updated, n_tup_hot_upd::int AS hot
            FROM pg_stat_xact_user_tables WHERE relid = 'public.devices'::regclass`);
        return row!;
      };
      const beats = { updated: 0, hot: 0 };
      for (let i = 0; i < BEATS; i++) {
        const [device] = await tx.execute<{ id: string }>(sql`
          INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status, last_seen_at)
          VALUES (${org.id}, ${site!.id}, ${`hot-update-${i}`}, ${`hot-update-${i}`}, 'windows', '11', 'amd64', '2.0.0', 'online', now() - interval '1 minute')
          RETURNING id`);
        const before = await counts();
        // The columns a steady heartbeat changes (routes/agents/heartbeat.ts).
        await tx.execute(sql`
          UPDATE devices
             SET last_seen_at = now(), status = 'online', uptime_seconds = ${60 * i}, updated_at = now()
           WHERE id = ${device!.id}`);
        const after = await counts();
        beats.updated += after.updated - before.updated;
        beats.hot += after.hot - before.hot;
      }
      expect(beats).toEqual({ updated: BEATS, hot: BEATS });
    });
  });
});
