/**
 * The storage runway's "still gathering history" count and the partial index
 * that serves it (disk space over time W10, #13174, feature #13090).
 *
 * `device_volumes_org_gathering_idx` changes no result, so these tests pin two
 * things: the migration and the schema declare the same index, on `org_id`
 * with the predicate `forecast_state = 'insufficient_history'` (the planner
 * can only use it while that predicate matches the count's literal), and the
 * count is still exactly
 * the `insufficient_history` rows in the caller's scope, read over HTTP with
 * real tokens on the unprivileged `breeze_app` connection, so forced RLS applies.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import type { StorageRunwayResponse } from '@breeze/shared';
import { deviceVolumes, organizationUsers } from '../../db/schema';
import { analyticsRoutes } from '../../routes/analytics';
import { clearPermissionCache } from '../../services/permissions';
import {
  createDevice, createOrganization, createPartner, createSite, setupTestEnvironment, type TestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const INDEX = 'device_volumes_org_gathering_idx';
const READ = [{ resource: 'devices', action: 'read' }];
const GiB = 2 ** 30;

type State = 'growing' | 'variable' | 'stable' | 'stale' | 'insufficient_history' | null;

/** One `device_volumes` row carrying the stored forecast columns a state leaves (projections in the past, so every window holds them). */
async function insertVolume(orgId: string, deviceId: string, mount: string, state: State): Promise<void> {
  const paced = state === 'growing' || state === 'variable' || state === 'stable';
  await getTestDb().execute(sql`
    INSERT INTO device_volumes
      (org_id, device_id, volume_key, mount_point, fs_type, is_os_volume, first_recorded_on, last_recorded_on,
       forecast_state, pace_bytes_per_day, projected_full_on, forecast_basis_days, forecast_uses_estimated,
       forecast_computed_for, forecast_total_bytes, forecast_free_bytes)
    VALUES (${orgId}::uuid, ${deviceId}::uuid, ${mount}, ${mount}, 'NTFS', false, '2026-08-01'::date, '2026-12-03'::date,
            ${state}, ${paced ? 0.5 * GiB : null}::double precision,
            ${state === 'growing' ? '2026-01-01' : null}::date,
            ${state === null ? null : state === 'insufficient_history' ? 9 : 80}::integer,
            ${state === null ? null : false}::boolean,
            ${state === null ? null : '2026-12-03'}::date,
            ${state === null ? null : 500 * GiB}::bigint,
            ${state === null ? null : 100 * GiB}::bigint)
  `);
}

const EVERY_STATE: State[] = ['growing', 'variable', 'stable', 'stale', 'insufficient_history', null];

/**
 * In `orgId`: a device on `siteA` with a volume in every state plus one more
 * gathering volume (2 gathering), a device on `siteB` with a volume in every
 * state (1 gathering), and a decommissioned device on `siteA` whose gathering
 * volume is not counted. Returns the gathering count per site and the org total.
 */
async function seedEveryState(orgId: string, siteA: string, siteB: string) {
  const devA = (await createDevice({ orgId, siteId: siteA })).id;
  const devB = (await createDevice({ orgId, siteId: siteB })).id;
  const retired = (await createDevice({ orgId, siteId: siteA })).id;
  await getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${retired}::uuid`);
  for (const [i, state] of EVERY_STATE.entries()) {
    await insertVolume(orgId, devA, `A${i}:`, state);
    await insertVolume(orgId, devB, `B${i}:`, state);
  }
  await insertVolume(orgId, devA, 'Z:', 'insufficient_history');
  await insertVolume(orgId, retired, 'C:', 'insufficient_history');
  return { siteA: 2, siteB: 1, total: 3 };
}

/** Another partner's org with gathering volumes: never in anyone's count here. */
async function seedStranger() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const dev = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  for (const m of ['C:', 'D:']) await insertVolume(org.id, dev, m, 'insufficient_history');
}

const app = new Hono();
app.route('/analytics', analyticsRoutes);

async function gathering(env: TestEnvironment, query = ''): Promise<number> {
  const response = await app.request(`/analytics/storage-runway${query}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as StorageRunwayResponse).gatheringCount;
}

async function setSiteList(env: TestEnvironment, siteIds: string[] | null) {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

describe('device_volumes_org_gathering_idx', () => {
  runDb('the migration and the schema declare the same partial index', async () => {
    const rows = await getTestDb().execute<{ indexdef: string }>(sql`
      SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'device_volumes' AND indexname = ${INDEX}
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(
      /USING btree \(org_id\) WHERE \(\(forecast_state\)::text = 'insufficient_history'::text\)$/,
    );
    const declared = getTableConfig(deviceVolumes).indexes.find((i) => i.config.name === INDEX);
    expect(declared).toBeDefined();
    expect(declared!.config.columns.map((c) => ('name' in c ? c.name : null))).toEqual(['org_id']);
    expect(new PgDialect().sqlToQuery(declared!.config.where!).sql).toBe("forecast_state = 'insufficient_history'");
  });
});

describe('the gathering count with the index in place', () => {
  runDb('an org caller counts exactly its org\'s gathering volumes, and a site-restricted caller only its sites\'', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const site2 = (await createSite({ orgId: env.organization.id, name: 'Site 2' })).id;
    const expected = await seedEveryState(env.organization.id, env.site.id, site2);
    // A sibling org under the same partner and a stranger: neither counts for this org's user.
    const sibling = await createOrganization({ partnerId: env.partner.id });
    const siblingSite = (await createSite({ orgId: sibling.id })).id;
    await seedEveryState(sibling.id, siblingSite, siblingSite);
    await seedStranger();

    expect(await gathering(env)).toBe(expected.total);

    await setSiteList(env, [env.site.id]);
    expect(await gathering(env)).toBe(expected.siteA);
    await setSiteList(env, [site2]);
    expect(await gathering(env)).toBe(expected.siteB);
  });

  runDb('a partner caller counts every reachable org\'s gathering volumes, and ?orgId narrows to one', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ });
    const site2 = (await createSite({ orgId: env.organization.id, name: 'Site 2' })).id;
    const a = await seedEveryState(env.organization.id, env.site.id, site2);
    const orgB = await createOrganization({ partnerId: env.partner.id, name: 'Org B' });
    const b1 = (await createSite({ orgId: orgB.id, name: 'Site 1' })).id;
    const b2 = (await createSite({ orgId: orgB.id, name: 'Site 2' })).id;
    const b = await seedEveryState(orgB.id, b1, b2);
    await seedStranger();

    expect(await gathering(env)).toBe(a.total + b.total);
    expect(await gathering(env, `?orgId=${orgB.id}`)).toBe(b.total);
    expect(await gathering(env, `?orgId=${env.organization.id}`)).toBe(a.total);
  });
});
