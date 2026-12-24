/**
 * `patch.missing` of `POST /devices/query`: the devices behind the number the
 * patch list shows (`outstandingDeviceCount`), against real Postgres as
 * `breeze_app`, through the real auth middleware and request RLS context.
 *
 * - The number, the names behind it and the list are the same devices for a
 *   partner user, a partner user limited to organizations, an organization
 *   user and one limited to sites.
 * - Everything that turns the list's filter into device ids or rows
 *   (`/query/targets` per bulk action, its preflight, `/query/counts`,
 *   `/query/export`) reaches exactly the listed devices.
 * - A request that does not name the projection the field belongs to is
 *   refused, never answered for every device.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchMissing.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEVICE_BULK_ACTIONS, type DeviceBulkActionId } from '@breeze/shared';
import { getTestDb } from './setup';
import {
  assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import { devicePatches, devices, organizationUsers, partnerUsers, patchApprovals, patches, patchPolicies } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { filterRoutes } from '../../routes/filters';
import { groupRoutes } from '../../routes/groups';
import { patchRoutes } from '../../routes/patches';
import { updateRingRoutes } from '../../routes/updateRings';
import { createAccessToken } from '../../services/jwt';
import { insertDevices, insertManualAssets, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono();
app.route('/devices', deviceRoutes);
app.use('/patches/*', authMiddleware);
app.route('/patches', patchRoutes);
app.route('/update-rings', updateRingRoutes);
app.route('/filters', filterRoutes);
app.route('/groups', groupRoutes);

type Send = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<Response>;

async function client(opts: {
  scope: 'partner' | 'organization'; partnerId: string; orgId?: string; siteIds?: string[]; orgIds?: string[]; mfa?: boolean;
}): Promise<Send> {
  const orgId = opts.orgId ?? null;
  const user = await createUser({ partnerId: opts.partnerId, ...(orgId ? { orgId } : {}), email: `missing-${randomUUID()}@example.com` });
  const role = await createRole(orgId ? { scope: 'organization', orgId } : { scope: 'partner', partnerId: opts.partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (orgId) {
    await assignUserToOrganization(user.id, orgId, role.id);
    if (opts.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: opts.siteIds }).where(eq(organizationUsers.userId, user.id));
  } else {
    await assignUserToPartner(user.id, opts.partnerId, role.id, 'all');
    if (opts.orgIds) {
      await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: opts.orgIds }).where(eq(partnerUsers.userId, user.id));
    }
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId: opts.partnerId, scope: opts.scope, mfa: opts.mfa ?? false, aep: 1, mep: 1, sid: randomUUID(),
  });
  return async (method, path, body) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function json<T>(res: Response): Promise<T> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function catalogPatch(title: string): Promise<string> {
  const [row] = await getTestDb().insert(patches).values({
    source: 'microsoft', severity: 'important', externalId: `missing:${randomUUID()}`, title, osTypes: ['windows'],
  }).returning({ id: patches.id });
  return row!.id;
}

async function report(patchId: string, deviceId: string, orgId: string, status: 'pending' | 'installed' | 'skipped' | 'missing' | 'failed' = 'pending') {
  await getTestDb().insert(devicePatches).values({ deviceId, orgId, patchId, status, lastCheckedAt: new Date() });
}

const missing = (patchId: string) => ({ operator: 'AND', conditions: [{ field: 'patch.missing', operator: 'equals', value: patchId }] });
const include = (args: Record<string, unknown> = {}) => [{ name: 'patch', args }];
const missingQuery = (patchId: string, overrides: Record<string, unknown> = {}) =>
  listQuery({ include: include(), filter: missing(patchId), ...overrides });

async function listed(send: Send, query: Record<string, unknown>): Promise<string[]> {
  const body = await json<{ data: Array<{ id: string }>; pagination: { total: number } }>(await send('POST', '/devices/query', query));
  expect(body.pagination.total).toBe(body.data.length);
  return body.data.map((row) => row.id).sort();
}

/** The number on the patch's row, and the names behind it. */
async function numberAndNames(send: Send, patchId: string, orgId?: string): Promise<{ count: number | undefined; ids: string[]; total: number }> {
  const org = orgId ? `&orgId=${orgId}` : '';
  const list = await json<{ data: Array<{ id: string; outstandingDeviceCount: number }> }>(await send('GET', `/patches?limit=100${org}`));
  const names = await send('GET', `/patches/${patchId}/devices?limit=100${org}`);
  const count = list.data.find((row) => row.id === patchId)?.outstandingDeviceCount;
  if (names.status === 404) return { count, ids: [], total: 0 };
  const body = await json<{ data: Array<{ deviceId: string }>; pagination: { total: number } }>(names);
  return { count, ids: body.data.map((row) => row.deviceId).sort(), total: body.pagination.total };
}

interface World {
  f: TwoPartners;
  patchId: string;
  otherPatch: string;
  a1: string; a1Offline: string; a2: string; b1: string; c1: string;
}

/**
 * The patch is outstanding on five live devices (two at A1, one at A2, one at
 * B1, one of the other partner), and also reported by devices neither the
 * number nor the list may show: installed, a scan tombstone, removed,
 * temporary, and in the holding organization.
 */
async function world(): Promise<World> {
  const f = await seedTwoPartners();
  const patchId = await catalogPatch(`Missing ${randomUUID().slice(0, 8)}`);
  const otherPatch = await catalogPatch(`Other ${randomUUID().slice(0, 8)}`);
  const A1 = { orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' as const };
  const [a1, a1Offline, a2, b1, c1, installed, tombstone, removed, ephemeral, elsewhere] = await insertDevices([
    { ...A1, hostname: 'm-a1' },
    { ...A1, hostname: 'm-a1-offline', status: 'offline' },
    { ...A1, siteId: f.p1.siteA2, hostname: 'm-a2' },
    { ...A1, orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'm-b1' },
    { ...A1, orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'm-c1' },
    { ...A1, hostname: 'm-installed' },
    { ...A1, hostname: 'm-tombstone' },
    { ...A1, hostname: 'm-removed', status: 'decommissioned' },
    { ...A1, hostname: 'm-ephemeral', isEphemeral: true },
    { ...A1, hostname: 'm-other-patch' },
  ]);
  const parked = randomUUID();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    await tx.insert(devices).values({
      id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'm-parked',
      status: 'online', osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0',
    });
  });
  for (const id of [a1!, a1Offline!, a2!, removed!, ephemeral!]) await report(patchId, id, f.p1.orgA);
  await report(patchId, b1!, f.p1.orgB);
  await report(patchId, c1!, f.p2.orgC);
  await report(patchId, parked, f.p1.holding);
  await report(patchId, installed!, f.p1.orgA, 'installed');
  await report(patchId, tombstone!, f.p1.orgA, 'missing');
  await report(otherPatch, elsewhere!, f.p1.orgA);
  await report(otherPatch, a1!, f.p1.orgA);
  return { f, patchId, otherPatch, a1: a1!, a1Offline: a1Offline!, a2: a2!, b1: b1!, c1: c1! };
}

describe('devices missing one patch: the number and the list', () => {
  let w: World;
  beforeEach(async () => { if (process.env.DATABASE_URL) w = await world(); });

  runDb('are the same devices for every kind of caller', async () => {
    const { f } = w;
    const callers: Array<[string, Send, string[]]> = [
      ['partner', await client({ scope: 'partner', partnerId: f.p1.id }), [w.a1, w.a1Offline, w.a2, w.b1]],
      ['partner limited to one organization', await client({ scope: 'partner', partnerId: f.p1.id, orgIds: [f.p1.orgB] }), [w.b1]],
      ['organization', await client({ scope: 'organization', partnerId: f.p1.id, orgId: f.p1.orgA }), [w.a1, w.a1Offline, w.a2]],
      ['limited to one site', await client({ scope: 'organization', partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [f.p1.siteA2] }), [w.a2]],
      ['limited to no site', await client({ scope: 'organization', partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [] }), []],
      ['other partner', await client({ scope: 'partner', partnerId: f.p2.id }), [w.c1]],
    ];
    for (const [name, send, expected] of callers) {
      const { count, ids, total } = await numberAndNames(send, w.patchId);
      expect(await listed(send, missingQuery(w.patchId)), `${name}: list`).toEqual([...expected].sort());
      expect(ids, `${name}: names`).toEqual([...expected].sort());
      expect(total, `${name}: total of the names`).toBe(expected.length);
      // The list of patches leaves out a patch none of the caller's devices reported.
      expect(count ?? 0, `${name}: number`).toBe(expected.length);
    }
  });

  runDb('agree within one organization, and in a ring that does not hold the patch', async () => {
    const { f } = w;
    const send = await client({ scope: 'partner', partnerId: f.p1.id });
    const inOrg = await numberAndNames(send, w.patchId, f.p1.orgA);
    const list = await listed(send, missingQuery(w.patchId, { scope: { orgIds: [f.p1.orgA] } }));
    expect(list).toEqual([w.a1, w.a1Offline, w.a2].sort());
    expect(inOrg).toEqual({ count: 3, ids: list, total: 3 });

    const [ring] = await getTestDb().insert(patchPolicies).values({ partnerId: f.p1.id, kind: 'ring', name: `Ring ${randomUUID().slice(0, 6)}` })
      .returning({ id: patchPolicies.id });
    await getTestDb().insert(patchApprovals).values({ partnerId: f.p1.id, patchId: w.otherPatch, ringId: ring!.id, status: 'approved', approvedAt: new Date() });
    expect(await listed(send, missingQuery(w.patchId, { include: include({ ringId: ring!.id }) }))).toEqual([w.a1, w.a1Offline, w.a2, w.b1].sort());
  });

  runDb('the number on an update ring\'s own list is the same', async () => {
    const { f } = w;
    const [ring] = await getTestDb().insert(patchPolicies).values({ partnerId: f.p1.id, kind: 'ring', name: `Ring ${randomUUID().slice(0, 6)}` })
      .returning({ id: patchPolicies.id });
    const send = await client({ scope: 'partner', partnerId: f.p1.id });
    for (const [org, expected] of [['', 4], [`&orgId=${f.p1.orgA}`, 3]] as const) {
      const body = await json<{ data: Array<{ id: string; outstandingDeviceCount: number }> }>(
        await send('GET', `/update-rings/${ring!.id}/patches?limit=100${org}`));
      expect(body.data.find((row) => row.id === w.patchId)?.outstandingDeviceCount, org).toBe(expected);
    }
  });

  runDb('a quarantined device that needs the patch is in the number, the names and the list', async () => {
    const { f } = w;
    const [quarantined] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows', hostname: 'm-quarantined', status: 'quarantined' },
    ]);
    await report(w.patchId, quarantined!, f.p1.orgA);
    const send = await client({ scope: 'partner', partnerId: f.p1.id });
    const list = await listed(send, missingQuery(w.patchId));
    expect(list).toEqual([w.a1, w.a1Offline, w.a2, w.b1, quarantined!].sort());
    expect(await numberAndNames(send, w.patchId)).toEqual({ count: 5, ids: list, total: 5 });
  });

  runDb('a decision about the patch changes neither: the devices still miss it until they report it installed', async () => {
    const { f } = w;
    const send = await client({ scope: 'partner', partnerId: f.p1.id });
    const all = [w.a1, w.a1Offline, w.a2, w.b1].sort();
    const same = async (name: string, expected: string[]) => {
      expect(await listed(send, missingQuery(w.patchId)), name).toEqual(expected);
      expect(await numberAndNames(send, w.patchId), name).toEqual({ count: expected.length, ids: expected, total: expected.length });
    };
    const decision = { partnerId: f.p1.id, patchId: w.patchId, ringId: null };
    await getTestDb().insert(patchApprovals).values({ ...decision, status: 'rejected' });
    await same('declined', all);
    await getTestDb().update(patchApprovals).set({ status: 'deferred', deferUntil: null }).where(eq(patchApprovals.patchId, w.patchId));
    await same('deferred without a date', all);
    await getTestDb().update(patchApprovals).set({ status: 'approved', approvedAt: new Date() }).where(eq(patchApprovals.patchId, w.patchId));
    await same('approved', all);
    // Installed since, or gone from a later scan: the row says so and the device leaves both.
    await getTestDb().update(devicePatches).set({ status: 'installed' }).where(eq(devicePatches.deviceId, w.a1));
    await getTestDb().update(devicePatches).set({ status: 'missing' }).where(eq(devicePatches.deviceId, w.a2));
    await same('installed on one, gone from another', [w.a1Offline, w.b1].sort());
  });

  runDb('a patch installed everywhere or unknown lists no device', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id });
    await getTestDb().update(devicePatches).set({ status: 'installed' }).where(eq(devicePatches.patchId, w.patchId));
    expect(await listed(send, missingQuery(w.patchId))).toEqual([]);
    expect(await numberAndNames(send, w.patchId)).toEqual({ count: 0, ids: [], total: 0 });
    expect(await listed(send, missingQuery(randomUUID()))).toEqual([]);
  });

  runDb('combines with the user\'s own filter, and no network or manual row matches it', async () => {
    const { f } = w;
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const send = await client({ scope: 'partner', partnerId: f.p1.id });
    const all = await listed(send, missingQuery(w.patchId, { class: 'all' }));
    expect(all).toEqual([w.a1, w.a1Offline, w.a2, w.b1].sort());
    const both = { operator: 'AND', conditions: [missing(w.patchId), { field: 'patch.pending', operator: 'greaterThan', value: 1 }] };
    expect(await listed(send, listQuery({ include: include(), filter: both }))).toEqual([w.a1]);
  });
});

describe('devices missing one patch: what acts on the filter reaches exactly the listed devices', () => {
  interface Resolution { eligibleIds: string[]; eligibleCount: number; blockReason: string | null; skipped: Record<string, number>; deviceReportedFields: string[] }
  let w: World;
  beforeEach(async () => { if (process.env.DATABASE_URL) w = await world(); });

  const agentActions = (Object.keys(DEVICE_BULK_ACTIONS) as DeviceBulkActionId[])
    // A decision on a device group's proposals names its group by a projection of its own page.
    .filter((id) => DEVICE_BULK_ACTIONS[id].matching && !['group-admit', 'group-dismiss'].includes(id));

  runDb('every bulk action resolves to listed devices only, and never to one that is not listed', async () => {
    const { f } = w;
    // Approved, so the install has something to do on each.
    await getTestDb().insert(patchApprovals).values({ partnerId: f.p1.id, patchId: w.patchId, ringId: null, status: 'approved', approvedAt: new Date() });
    for (const [name, send] of [
      ['partner', await client({ scope: 'partner', partnerId: f.p1.id })],
      ['site', await client({ scope: 'organization', partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [f.p1.siteA1] })],
    ] as Array<[string, Send]>) {
      const list = await listed(send, missingQuery(w.patchId));
      expect(list.length, name).toBeGreaterThan(0);
      expect(agentActions.length).toBeGreaterThan(5);
      for (const action of agentActions) {
        const res = await send('POST', '/devices/query/targets', { query: missingQuery(w.patchId), excluded: [], action });
        const result = await json<Resolution>(res);
        const skipped = Object.values(result.skipped).reduce((sum, n) => sum + n, 0);
        expect(result.eligibleCount + skipped, `${name} ${action}: accounts for every listed device`).toBe(list.length);
        expect(result.eligibleIds.filter((id) => !list.includes(id)), `${name} ${action}`).toEqual([]);
        expect(result.deviceReportedFields, `${name} ${action}`).toContain('patch.missing');
      }
      for (const action of ['patch-install', 'patch-scan', 'reboot'] as const) {
        const result = await json<Resolution>(await send('POST', '/devices/query/targets', { query: missingQuery(w.patchId), excluded: [], action }));
        expect([...result.eligibleIds].sort(), `${name} ${action}`).toEqual(list);
      }
    }
  });

  runDb('an unticked device is left out, and the preflight counts the same set', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id });
    const query = missingQuery(w.patchId);
    const result = await json<Resolution>(await send('POST', '/devices/query/targets', { query, excluded: [`agent:${w.a1}`], action: 'patch-scan' }));
    expect([...result.eligibleIds].sort()).toEqual([w.a1Offline, w.a2, w.b1].sort());
    const preflight = await json<{ counts: Record<string, { eligible: number }> }>(
      await send('POST', '/devices/query/targets', { query, excluded: [], countOnly: true, actions: ['patch-scan', 'reboot'] }),
    );
    expect(preflight.counts['patch-scan']!.eligible).toBe(4);
    expect(preflight.counts.reboot!.eligible).toBe(4);
  });

  runDb('a page\'s counts under the filter count the listed devices', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id });
    const body = await json<{ counts: Record<string, number> }>(await send('POST', '/devices/query/counts', {
      query: missingQuery(w.patchId),
      counts: [
        { key: 'all' },
        { key: 'other', filter: missing(w.otherPatch) },
      ],
    }));
    expect(body.counts).toEqual({ all: 4, other: 1 });
  });

  runDb('the export writes the listed devices and no other', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id });
    const res = await send('POST', '/devices/query/export', { query: missingQuery(w.patchId), columns: ['hostname'] });
    expect(res.status).toBe(200);
    const csv = await res.text();
    const names = [...csv.matchAll(/m-[a-z0-9-]+/g)].map((match) => match[0]);
    expect([...new Set(names)].sort()).toEqual(['m-a1', 'm-a1-offline', 'm-a2', 'm-b1']);
  });

  runDb('without the projection, or with a value that is no patch id, every door refuses', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id });
    const bad = [
      listQuery({ filter: missing(w.patchId) }),
      listQuery({ filter: missing(w.patchId), include: [{ name: 'brokenInstall' }] }),
      missingQuery('KB5034441'),
      listQuery({ include: include(), filter: { operator: 'AND', conditions: [{ field: 'patch.missing', operator: 'notEquals', value: w.patchId }] } }),
    ];
    for (const query of bad) {
      for (const [path, body] of [
        ['/devices/query', query],
        ['/devices/query/targets', { query, excluded: [], action: 'reboot' }],
        ['/devices/query/targets', { query, excluded: [], countOnly: true, actions: ['reboot'] }],
        ['/devices/query/export', { query, columns: ['hostname'] }],
      ] as Array<[string, unknown]>) {
        const res = await send('POST', path, body);
        expect(res.status, `${path} ${JSON.stringify(query)}`).toBe(400);
      }
    }
  });

  runDb('a device group\'s rule and the filter preview, which cannot read the field, refuse it', async () => {
    const send = await client({ scope: 'partner', partnerId: w.f.p1.id, mfa: true });
    const rule = (filterConditions: unknown) => send('POST', '/groups', {
      name: `Missing ${randomUUID().slice(0, 6)}`, type: 'dynamic', orgId: w.f.p1.orgA, filterConditions,
    });
    // Control: the same request with a rule the group can read is taken.
    expect((await rule({ operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] })).status).toBe(201);
    expect((await rule(missing(w.patchId))).status).toBe(400);
    const preview = await send('POST', '/filters/preview', { conditions: missing(w.patchId) });
    expect(preview.status).toBe(400);
  });
});
