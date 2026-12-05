/**
 * The storage runway (disk space over time W06 / plan W03b, #13090, contract
 * C5, spec §7.2) on real PostgreSQL.
 *
 * Service level: `listStorageRunway` is called inside a system context with
 * the scope conditions each test supplies, so these tests pin what the SQL
 * itself filters, ranks and counts. Route level (further down): the same
 * fixtures read over HTTP with real tokens on the unprivileged connection, so
 * RLS, the org switcher and the site list apply as they do in production.
 *
 * Fixtures are written over the admin connection with `'<day>'::date`
 * literals, so nothing depends on the session time zone. `TODAY` is passed to
 * the service explicitly.
 */
import './setup';

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import type { StorageRunwayResponse, StorageRunwayRow } from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import { deviceVolumes, devices, organizationUsers } from '../../db/schema';
import { analyticsRoutes } from '../../routes/analytics';
import { clearPermissionCache } from '../../services/permissions';
import { listStorageRunway, type StorageRunwayWindow } from '../../services/storageRunway';
import {
  createDevice, createOrganization, createPartner, createSite, setupTestEnvironment, type TestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GiB = 2 ** 30;
const TODAY = '2026-12-03';

const admin = (query: SQL) => getTestDb().execute(query);

type ForecastState = 'growing' | 'variable' | 'stable' | 'stale' | 'insufficient_history';

interface VolumeSeed {
  orgId: string;
  deviceId: string;
  mount: string;
  state: ForecastState | null;
  projected?: string | null;
  earliest?: string | null;
  pace?: number | null;
  estimated?: boolean | null;
  computedFor?: string | null;
  totalGiB?: number | null;
  freeGiB?: number | null;
  basisDays?: number | null;
}

/** One `device_volumes` row with its stored forecast columns, as the nightly job leaves them. */
async function insertVolume(v: VolumeSeed): Promise<string> {
  const growing = v.state === 'growing';
  const pace = v.pace !== undefined ? v.pace : v.state === 'stale' || v.state === 'insufficient_history' || v.state === null ? null : 0.5 * GiB;
  const projected = v.projected !== undefined ? v.projected : growing ? '2026-12-20' : null;
  const total = v.totalGiB !== undefined ? v.totalGiB : v.state === null ? null : 500;
  const free = v.freeGiB !== undefined ? v.freeGiB : v.state === null ? null : 100;
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_volumes
      (org_id, device_id, volume_key, mount_point, fs_type, is_os_volume, first_recorded_on, last_recorded_on,
       forecast_state, pace_bytes_per_day, projected_full_on, earliest_full_on, forecast_basis_days,
       forecast_uses_estimated, forecast_computed_for, forecast_total_bytes, forecast_free_bytes)
    VALUES (${v.orgId}::uuid, ${v.deviceId}::uuid, ${v.mount}, ${v.mount}, 'NTFS', false, '2026-08-01'::date, ${TODAY}::date,
            ${v.state}, ${pace}::double precision, ${projected}::date, ${v.earliest ?? null}::date,
            ${v.basisDays !== undefined ? v.basisDays : v.state === null ? null : 80}::integer,
            ${v.estimated !== undefined ? v.estimated : v.state === null ? null : false}::boolean,
            ${v.computedFor !== undefined ? v.computedFor : v.state === null ? null : TODAY}::date,
            ${total === null ? null : Math.round(total * GiB)}::bigint,
            ${free === null ? null : Math.round(free * GiB)}::bigint)
    RETURNING id::text
  `);
  return row!.id;
}

async function seedOrg(opts: { orgName?: string; partnerId?: string; type?: 'unassigned_pool' } = {}) {
  const partnerId = opts.partnerId ?? (await createPartner()).id;
  const org = await createOrganization({ partnerId, ...(opts.orgName ? { name: opts.orgName } : {}), ...(opts.type ? { type: opts.type } : {}) });
  const site1 = await createSite({ orgId: org.id, name: 'Site 1' });
  const site2 = await createSite({ orgId: org.id, name: 'Site 2' });
  return { partnerId, orgId: org.id, orgName: org.name, site1: site1.id, site2: site2.id };
}

const run = (scope: ReadonlyArray<SQL | undefined>, withinDays: StorageRunwayWindow = 90, page = 1, limit = 50) =>
  withSystemDbAccessContext(() => listStorageRunway({ scope, withinDays, page, limit, today: TODAY }));

const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What the web list (and an AI answer) receives: the response after a JSON
 * round trip. Every number a finite JSON number, every day a `YYYY-MM-DD`
 * string, and nothing lost on the way.
 */
function assertRunwayContract(res: StorageRunwayResponse): void {
  const json = JSON.parse(JSON.stringify(res)) as Record<string, unknown>;
  expect(json).toEqual(res);
  expect(Object.keys(json).sort()).toEqual(['data', 'gatheringCount', 'pagination']);
  const pagination = json.pagination as Record<string, unknown>;
  for (const k of ['page', 'limit', 'total'] as const) expect(isFiniteNumber(pagination[k]), `pagination.${k}`).toBe(true);
  expect(isFiniteNumber(json.gatheringCount)).toBe(true);
  const data = json.data as Array<Record<string, unknown>>;
  expect(Array.isArray(data)).toBe(true);
  for (const row of data) {
    expect(Object.keys(row).sort()).toEqual([
      'computedFor', 'deviceId', 'deviceName', 'earliestFullOn', 'freeBytes', 'mountPoint', 'orgId', 'orgName',
      'paceBytesPerDay', 'projectedFullOn', 'siteId', 'siteName', 'totalBytes', 'usesEstimatedHistory', 'volumeId',
    ]);
    for (const k of ['volumeId', 'deviceId', 'deviceName', 'orgId', 'orgName', 'mountPoint']) expect(typeof row[k], k).toBe('string');
    for (const k of ['siteId', 'siteName']) expect(row[k] === null || typeof row[k] === 'string', k).toBe(true);
    for (const k of ['totalBytes', 'freeBytes', 'paceBytesPerDay']) expect(isFiniteNumber(row[k]), k).toBe(true);
    expect(row.projectedFullOn).toMatch(DAY);
    expect(row.computedFor).toMatch(DAY);
    expect(row.earliestFullOn === null || DAY.test(row.earliestFullOn as string)).toBe(true);
    expect(typeof row.usesEstimatedHistory).toBe('boolean');
  }
}

describe('listStorageRunway', () => {
  runDb('lists growing volumes soonest first with every C5 field', async () => {
    const a = await seedOrg({ orgName: 'Org A' });
    const dev = (await createDevice({ orgId: a.orgId, siteId: a.site1, hostname: 'srv-01-host' })).id;
    await admin(sql`UPDATE devices SET display_name = 'SRV-01' WHERE id = ${dev}::uuid`);
    const dev2 = (await createDevice({ orgId: a.orgId, siteId: a.site2, hostname: 'PC-02' })).id;

    const v1 = await insertVolume({ orgId: a.orgId, deviceId: dev, mount: 'C:', state: 'growing', projected: '2026-12-20', earliest: '2026-12-15', estimated: true });
    const v2 = await insertVolume({ orgId: a.orgId, deviceId: dev, mount: 'D:', state: 'growing', projected: '2026-12-10', earliest: null, pace: 1.5 * GiB, totalGiB: 1800, freeGiB: 200, computedFor: '2026-12-01' });
    // Real states that are not rows and not "gathering".
    await insertVolume({ orgId: a.orgId, deviceId: dev, mount: 'E:', state: 'stable' });
    await insertVolume({ orgId: a.orgId, deviceId: dev, mount: 'F:', state: 'variable', earliest: '2026-12-12' });
    await insertVolume({ orgId: a.orgId, deviceId: dev, mount: 'G:', state: 'stale' });
    // Gathering.
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'C:', state: 'insufficient_history' });
    // Not computed / not a carrier: in neither the rows nor any count.
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'H:', state: null });
    // Growing but missing a stored column the row needs: not a row.
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'I:', state: 'growing', computedFor: null });
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'J:', state: 'growing', totalGiB: null });
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'K:', state: 'growing', projected: null });
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'L:', state: 'growing', pace: null });
    await insertVolume({ orgId: a.orgId, deviceId: dev2, mount: 'M:', state: 'growing', estimated: null });

    const res = await run([eq(deviceVolumes.orgId, a.orgId)], 90);
    assertRunwayContract(res);
    expect(res.data.map((r) => r.volumeId)).toEqual([v2, v1]);
    expect(res.data[0]).toEqual<StorageRunwayRow>({
      volumeId: v2, deviceId: dev, deviceName: 'SRV-01', orgId: a.orgId, orgName: 'Org A',
      siteId: a.site1, siteName: 'Site 1', mountPoint: 'D:',
      totalBytes: 1800 * GiB, freeBytes: 200 * GiB, paceBytesPerDay: 1.5 * GiB,
      projectedFullOn: '2026-12-10', earliestFullOn: null, usesEstimatedHistory: false, computedFor: '2026-12-01',
    });
    expect(res.data[1]).toMatchObject({ earliestFullOn: '2026-12-15', usesEstimatedHistory: true, computedFor: TODAY });
    expect(res.pagination).toEqual({ page: 1, limit: 50, total: 2 });
    expect(res.gatheringCount).toBe(1);
  });

  runDb('the window includes today + withinDays and excludes the day after', async () => {
    const a = await seedOrg();
    const dev = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    // today + 30 / + 31, + 180 / + 181, already past, and three years out.
    for (const [mount, projected] of [
      ['A:', '2027-01-02'], ['B:', '2027-01-03'], ['C:', '2026-11-30'], ['D:', '2029-11-01'],
      ['E:', '2027-06-01'], ['F:', '2027-06-02'],
    ] as const) {
      await insertVolume({ orgId: a.orgId, deviceId: dev, mount, state: 'growing', projected });
    }
    const scope = [eq(deviceVolumes.orgId, a.orgId)];
    const days = async (w: StorageRunwayWindow) => (await run(scope, w)).data.map((r) => r.projectedFullOn);
    expect(await days(30)).toEqual(['2026-11-30', '2027-01-02']);
    expect((await run(scope, 30)).pagination.total).toBe(2);
    expect(await days(90)).toEqual(['2026-11-30', '2027-01-02', '2027-01-03']);
    expect(await days(180)).toEqual(['2026-11-30', '2027-01-02', '2027-01-03', '2027-06-01']);
    expect((await run(scope, 180)).pagination.total).toBe(4);
    expect(await days('all')).toEqual(['2026-11-30', '2027-01-02', '2027-01-03', '2027-06-01', '2027-06-02', '2029-11-01']);
    expect((await run(scope, 'all')).pagination.total).toBe(6);
  });

  runDb('leaves out Quick Support, parked and decommissioned devices', async () => {
    const a = await seedOrg();
    const parked = await seedOrg({ partnerId: a.partnerId, type: 'unassigned_pool' });
    const ephemeral = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    await admin(sql`UPDATE devices SET is_ephemeral = true WHERE id = ${ephemeral}::uuid`);
    const retired = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    await admin(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${retired}::uuid`);
    const parkedDev = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      const [row] = await tx.execute<{ id: string }>(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
        VALUES (${parked.orgId}::uuid, ${parked.site1}::uuid, ${`agent-${parked.orgId}`}, 'parked-host', 'windows', '11', 'amd64', '2.0.0')
        RETURNING id::text
      `);
      return row!.id;
    });
    for (const [orgId, deviceId] of [[a.orgId, ephemeral], [a.orgId, retired], [parked.orgId, parkedDev]] as const) {
      await insertVolume({ orgId, deviceId, mount: 'C:', state: 'growing' });
      await insertVolume({ orgId, deviceId, mount: 'D:', state: 'insufficient_history' });
    }
    const res = await run([inArray(deviceVolumes.orgId, [a.orgId, parked.orgId])], 'all');
    expect(res).toEqual({ data: [], pagination: { page: 1, limit: 50, total: 0 }, gatheringCount: 0 });
  });

  runDb('a site-restricted caller sees only their sites\' rows, total and gathering count', async () => {
    const a = await seedOrg();
    const d1 = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    const d2 = (await createDevice({ orgId: a.orgId, siteId: a.site2 })).id;
    for (const m of ['C:', 'D:']) await insertVolume({ orgId: a.orgId, deviceId: d1, mount: m, state: 'growing' });
    await insertVolume({ orgId: a.orgId, deviceId: d1, mount: 'E:', state: 'insufficient_history' });
    for (const m of ['C:', 'D:', 'E:']) await insertVolume({ orgId: a.orgId, deviceId: d2, mount: m, state: 'growing', projected: '2026-12-05' });
    for (const m of ['F:', 'G:']) await insertVolume({ orgId: a.orgId, deviceId: d2, mount: m, state: 'insufficient_history' });

    const org = eq(deviceVolumes.orgId, a.orgId);
    const unrestricted = await run([org]);
    expect(unrestricted.pagination.total).toBe(5);
    expect(unrestricted.gatheringCount).toBe(3);

    // limit 1, so a wrong total could not hide behind the visible rows.
    const restricted = await run([org, inArray(devices.siteId, [a.site1])], 90, 1, 1);
    expect(restricted.pagination.total).toBe(2);
    expect(restricted.gatheringCount).toBe(1);
    expect(restricted.data).toHaveLength(1);
    expect(restricted.data.every((r) => r.siteId === a.site1)).toBe(true);
    const all = [...(await run([org, inArray(devices.siteId, [a.site1])])).data];
    expect(all.map((r) => r.siteId)).toEqual([a.site1, a.site1]);
  });

  runDb('pages with a stable order', async () => {
    const a = await seedOrg();
    const dev = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    const days = ['2026-12-20', '2026-12-08', '2026-12-08', '2027-01-15', '2026-12-30'];
    for (const [i, projected] of days.entries()) {
      await insertVolume({ orgId: a.orgId, deviceId: dev, mount: `V${i}:`, state: 'growing', projected });
    }
    const scope = [eq(deviceVolumes.orgId, a.orgId)];
    const unpaged = (await run(scope, 90, 1, 100)).data.map((r) => r.volumeId);
    expect(unpaged).toHaveLength(5);
    const paged: string[] = [];
    for (const page of [1, 2, 3]) {
      const res = await run(scope, 90, page, 2);
      expect(res.pagination).toEqual({ page, limit: 2, total: 5 });
      paged.push(...res.data.map((r) => r.volumeId));
    }
    expect(paged).toEqual(unpaged);
    // Ties on the day are broken by volume id.
    const tied = (await run(scope, 90, 1, 100)).data.filter((r) => r.projectedFullOn === '2026-12-08').map((r) => r.volumeId);
    expect(tied).toEqual([...tied].sort());
    // A page past the end is empty, with the same total.
    expect(await run(scope, 90, 4, 2)).toMatchObject({ data: [], pagination: { page: 4, limit: 2, total: 5 } });
  });

  runDb('another org\'s volumes never appear under an org condition', async () => {
    const a = await seedOrg();
    const b = await seedOrg({ partnerId: a.partnerId });
    const da = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    const db2 = (await createDevice({ orgId: b.orgId, siteId: b.site1 })).id;
    const mine = await insertVolume({ orgId: a.orgId, deviceId: da, mount: 'C:', state: 'growing' });
    await insertVolume({ orgId: b.orgId, deviceId: db2, mount: 'C:', state: 'growing', projected: '2026-12-04' });
    await insertVolume({ orgId: b.orgId, deviceId: db2, mount: 'D:', state: 'insufficient_history' });

    const res = await run([eq(deviceVolumes.orgId, a.orgId)], 'all');
    expect(res.data.map((r) => r.volumeId)).toEqual([mine]);
    expect(res.pagination.total).toBe(1);
    expect(res.gatheringCount).toBe(0);
  });

  runDb('an exact-device condition narrows rows and both counts', async () => {
    const a = await seedOrg();
    const d1 = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    const d2 = (await createDevice({ orgId: a.orgId, siteId: a.site1 })).id;
    const v = await insertVolume({ orgId: a.orgId, deviceId: d1, mount: 'C:', state: 'growing' });
    await insertVolume({ orgId: a.orgId, deviceId: d2, mount: 'C:', state: 'growing' });
    await insertVolume({ orgId: a.orgId, deviceId: d2, mount: 'D:', state: 'insufficient_history' });
    const res = await run([eq(deviceVolumes.orgId, a.orgId), inArray(deviceVolumes.deviceId, [d1])], 'all');
    expect(res.data.map((r) => r.volumeId)).toEqual([v]);
    expect(res.pagination.total).toBe(1);
    expect(res.gatheringCount).toBe(0);
  });

  runDb('rejects inputs that would read a different page than asked', async () => {
    const scope = [sql`false`];
    const call = (p: Partial<Parameters<typeof listStorageRunway>[0]>) =>
      withSystemDbAccessContext(() => listStorageRunway({ scope, withinDays: 90, page: 1, limit: 50, today: TODAY, ...p }));
    await expect(call({ limit: 101 })).rejects.toThrow();
    await expect(call({ limit: 0 })).rejects.toThrow();
    await expect(call({ page: 0 })).rejects.toThrow();
    await expect(call({ page: 1.5 })).rejects.toThrow();
    await expect(call({ today: '2026-12-3' })).rejects.toThrow();
    await expect(call({ withinDays: 45 as unknown as StorageRunwayWindow })).rejects.toThrow();
  });
});

/**
 * The web list's test fixture is this response, serialised. Ids are replaced
 * by stable placeholders in order of first appearance; every other value is
 * what the service returned. If the response shape or a value changes, this
 * fails until the fixture is regenerated with `WRITE_RUNWAY_FIXTURE=1`, so the
 * web test can never drift into agreeing with the component instead of the API.
 */
const WEB_FIXTURE = resolve(import.meta.dirname, '../../../../web/src/components/analytics/__fixtures__/storageRunwayResponse.json');

function withPlaceholderIds(res: StorageRunwayResponse): unknown {
  const seen = new Map<string, string>();
  const counters: Record<string, number> = {};
  const placeholder = (kind: string, id: string | null) => {
    if (id === null) return null;
    if (!seen.has(id)) {
      counters[kind] = (counters[kind] ?? 0) + 1;
      seen.set(id, `${kind}-${counters[kind]}`);
    }
    return seen.get(id)!;
  };
  return JSON.parse(JSON.stringify({
    ...res,
    data: res.data.map((r) => ({
      ...r,
      volumeId: placeholder('vol', r.volumeId),
      deviceId: placeholder('dev', r.deviceId),
      orgId: placeholder('org', r.orgId),
      siteId: placeholder('site', r.siteId),
    })),
  }));
}

describe('the web fixture', () => {
  runDb('is the serialised response of a real read', async () => {
    const a = await seedOrg({ orgName: 'Org A' });
    const b = await seedOrg({ orgName: 'Org B', partnerId: a.partnerId });
    const srv = (await createDevice({ orgId: a.orgId, siteId: a.site1, hostname: 'srv-01' })).id;
    await admin(sql`UPDATE devices SET display_name = 'SRV-01' WHERE id = ${srv}::uuid`);
    const pc = (await createDevice({ orgId: a.orgId, siteId: a.site2, hostname: 'PC-07' })).id;
    const nas = (await createDevice({ orgId: b.orgId, siteId: b.site1, hostname: 'NAS-01' })).id;

    // Already past its date: "due now". A TB-sized volume.
    await insertVolume({ orgId: a.orgId, deviceId: srv, mount: 'D:', state: 'growing', projected: '2026-12-01', earliest: null, pace: 4.75 * GiB, totalGiB: 1843.2, freeGiB: 12.5 });
    // Inside 90 days, built partly on estimated history.
    await insertVolume({ orgId: a.orgId, deviceId: pc, mount: 'C:', state: 'growing', projected: '2027-01-14', earliest: '2027-01-02', pace: 0.2 * GiB, totalGiB: 238, freeGiB: 8.4, estimated: true });
    // Beyond 90 days, from an older run ("as of").
    await insertVolume({ orgId: b.orgId, deviceId: nas, mount: '/volume1', state: 'growing', projected: '2027-04-20', earliest: '2027-03-01', pace: 7 * GiB, totalGiB: 8192, freeGiB: 921.6, computedFor: '2026-11-28' });
    await insertVolume({ orgId: a.orgId, deviceId: pc, mount: 'E:', state: 'insufficient_history' });
    await insertVolume({ orgId: b.orgId, deviceId: nas, mount: '/volume2', state: 'insufficient_history' });

    const res = await run([inArray(deviceVolumes.orgId, [a.orgId, b.orgId])], 'all', 1, 25);
    assertRunwayContract(res);
    expect(res.data).toHaveLength(3);
    const actual = withPlaceholderIds(res);
    if (process.env.WRITE_RUNWAY_FIXTURE === '1') {
      mkdirSync(dirname(WEB_FIXTURE), { recursive: true });
      writeFileSync(WEB_FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
    }
    expect(actual).toEqual(JSON.parse(readFileSync(WEB_FIXTURE, 'utf8')));
  });
});

/**
 * Over HTTP: real tokens, the real auth middleware and permission lookup, and
 * the unprivileged `breeze_app` connection, so forced RLS applies under the
 * route's own scope conditions.
 */
const app = new Hono();
app.route('/analytics', analyticsRoutes);

async function getRunway(env: TestEnvironment, query = '') {
  const response = await app.request(`/analytics/storage-runway${query}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });
  const raw = await response.text();
  // Error responses from middleware can be plain text ("Permission denied").
  const body = (raw.startsWith('{') ? JSON.parse(raw) : { error: raw }) as StorageRunwayResponse & { error?: string };
  return { status: response.status, body };
}

async function setSiteList(env: TestEnvironment, siteIds: string[] | null) {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

/** Site 1 (the env's own site): 2 growing + 1 gathering. Site 2: 3 growing + 2 gathering. */
async function seedTwoSites(env: TestEnvironment) {
  const orgId = env.organization.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' })).id;
  const d1 = (await createDevice({ orgId, siteId: env.site.id })).id;
  const d2 = (await createDevice({ orgId, siteId: site2 })).id;
  // Projections already in the past, so they are in every window whatever today is.
  for (const m of ['C:', 'D:']) await insertVolume({ orgId, deviceId: d1, mount: m, state: 'growing', projected: '2026-01-01' });
  await insertVolume({ orgId, deviceId: d1, mount: 'E:', state: 'insufficient_history' });
  for (const m of ['C:', 'D:', 'E:']) await insertVolume({ orgId, deviceId: d2, mount: m, state: 'growing', projected: '2025-12-01' });
  for (const m of ['F:', 'G:']) await insertVolume({ orgId, deviceId: d2, mount: m, state: 'insufficient_history' });
  return { site2, d1, d2 };
}

const READ = [{ resource: 'devices', action: 'read' }];

describe('GET /analytics/storage-runway', () => {
  runDb('a site-restricted user gets only allowed sites over HTTP', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const { site2 } = await seedTwoSites(env);

    const unrestricted = await getRunway(env);
    expect(unrestricted.status).toBe(200);
    expect(unrestricted.body.pagination.total).toBe(5);
    expect(unrestricted.body.gatheringCount).toBe(3);
    expect(unrestricted.body.data.map((r) => r.siteId)).toEqual([site2, site2, site2, env.site.id, env.site.id]);

    await setSiteList(env, [env.site.id]);
    const restricted = await getRunway(env, '?limit=1');
    expect(restricted.status).toBe(200);
    assertRunwayContract(restricted.body);
    expect(restricted.body.pagination).toEqual({ page: 1, limit: 1, total: 2 });
    expect(restricted.body.gatheringCount).toBe(1);
    expect(restricted.body.data.map((r) => r.siteId)).toEqual([env.site.id]);

    await setSiteList(env, []);
    const none = await getRunway(env);
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ data: [], pagination: { page: 1, limit: 50, total: 0 }, gatheringCount: 0 });
  });

  runDb('a partner user sees every reachable org, and ?orgId narrows to one', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ });
    const orgB = await createOrganization({ partnerId: env.partner.id, name: 'Org B' });
    const siteB = await createSite({ orgId: orgB.id });
    const devA = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
    const devB = (await createDevice({ orgId: orgB.id, siteId: siteB.id })).id;
    const volA = await insertVolume({ orgId: env.organization.id, deviceId: devA, mount: 'C:', state: 'growing', projected: '2025-12-20' });
    const volB = await insertVolume({ orgId: orgB.id, deviceId: devB, mount: 'C:', state: 'growing', projected: '2025-12-10' });
    await insertVolume({ orgId: orgB.id, deviceId: devB, mount: 'D:', state: 'insufficient_history' });
    // Another partner's org: never visible.
    const stranger = await seedOrg();
    const devS = (await createDevice({ orgId: stranger.orgId, siteId: stranger.site1 })).id;
    await insertVolume({ orgId: stranger.orgId, deviceId: devS, mount: 'C:', state: 'growing', projected: '2025-12-01' });
    await insertVolume({ orgId: stranger.orgId, deviceId: devS, mount: 'D:', state: 'insufficient_history' });

    const both = await getRunway(env);
    expect(both.status).toBe(200);
    assertRunwayContract(both.body);
    expect(both.body.data.map((r) => r.volumeId)).toEqual([volB, volA]);
    expect(both.body.pagination.total).toBe(2);
    expect(both.body.gatheringCount).toBe(1);

    const one = await getRunway(env, `?orgId=${env.organization.id}`);
    expect(one.body.data.map((r) => r.volumeId)).toEqual([volA]);
    expect(one.body.pagination.total).toBe(1);
    expect(one.body.gatheringCount).toBe(0);

    expect((await getRunway(env, `?orgId=${stranger.orgId}`)).status).toBe(403);
  });

  runDb('an org user of another org gets none of these rows and a zero count', async () => {
    const owner = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    await seedTwoSites(owner);
    const outsider = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });

    const res = await getRunway(outsider, '?withinDays=all');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], pagination: { page: 1, limit: 50, total: 0 }, gatheringCount: 0 });
    expect((await getRunway(outsider, `?orgId=${owner.organization.id}`)).status).toBe(403);
  });

  runDb('a user without devices.read gets 403', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [] });
    expect((await getRunway(env)).status).toBe(403);
  });

  runDb('malformed queries are 400', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    for (const q of ['withinDays=45', 'limit=101', 'limit=0', 'limit=abc', 'page=0', 'page=1.5', 'page=', 'orgId=nope']) {
      expect((await getRunway(env, `?${q}`)).status, q).toBe(400);
    }
  });
});
