/**
 * The `managementPosture` projection of `POST /devices/query` (feature #13852
 * W6b) against real Postgres as `breeze_app`, through the real auth middleware
 * and request RLS context:
 *
 * - the values, sort keys and filter fields the projection declares;
 * - parity with the page it replaces, `GET /devices/management-posture/devices`
 *   (the Fleet posture report's drill-down), for partner, organization,
 *   site-restricted and out-of-scope callers: the same devices and the same
 *   detection (the list never shows parked or Quick Support devices; for these
 *   callers the drill-down shows neither either);
 * - the read permission that page needs (`devices:read`): without it neither
 *   answers, so no projection value is returned.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListManagementPosture.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { devices, organizationUsers } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import {
  app, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface PostureValue { detected: boolean; status: string | null; version: string | null; scannedAt: string | null }
interface DrillRow { id: string; detectionStatus: string; detectionVersion: string | null; collectedAt: string | null }

interface Caller {
  post(body: unknown, path?: string): Promise<Response>;
  get(path: string): Promise<Response>;
}

const ALL = [{ resource: '*', action: '*' }];

function callerFor(token: string): Caller {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    post: (body, path = '/query') => Promise.resolve(app.request(`/devices${path}`, { method: 'POST', headers, body: JSON.stringify(body) })),
    get: (path) => Promise.resolve(app.request(`/devices${path}`, { headers })),
  };
}

async function token(userId: string, email: string, roleId: string, scope: 'partner' | 'organization', partnerId: string, orgId: string | null) {
  return createAccessToken({ sub: userId, email, roleId, orgId, partnerId, scope, mfa: false, aep: 1, mep: 1, sid: randomUUID() });
}

async function partnerCaller(partnerId: string, perms = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, email: `posture-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, perms);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return callerFor(await token(user.id, user.email, role.id, 'partner', partnerId, null));
}

async function orgCaller(partnerId: string, orgId: string, siteIds?: string[], perms = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `posture-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'organization', partnerId, orgId));
}

type Entry = { name: string; status: string; version?: string };
const posture = (collectedAt: string, categories: Record<string, Entry[]>) => ({
  collectedAt, scanDurationMs: 10, categories,
  identity: { joinType: 'none', azureAdJoined: false, domainJoined: false, workplaceJoined: false, source: 'test' },
});

const PRODUCT = 'Example RMM';
const include = (args: Record<string, unknown> = {}) => [{ name: 'managementPosture', args: { category: 'rmm', product: PRODUCT, ...args } }];
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const detectedTrue = { field: 'managementPosture.detected', operator: 'equals', value: true };

async function list(caller: Caller, body: Record<string, unknown>) {
  const res = await caller.post(listQuery(body));
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: Array<{ id: string; projections?: { managementPosture?: PostureValue } }>; pagination: { total: number | null } };
  return {
    ids: json.data.map((row) => row.id),
    total: json.pagination.total,
    value: Object.fromEntries(json.data.map((row) => [row.id, row.projections?.managementPosture])) as Record<string, PostureValue | undefined>,
  };
}

async function drill(caller: Caller, params: Record<string, string>) {
  const res = await caller.get(`/management-posture/devices?${new URLSearchParams({ limit: '500', ...params })}`);
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: { devices: DrillRow[]; total: number } };
  return json.data;
}

/**
 * Organization A (two sites) and B under partner 1, C under partner 2. Every
 * shape the drill-down distinguishes: active and installed entries of the
 * product (both on one device), another product only, the category absent, an
 * empty array, never scanned, decommissioned, Quick Support, and a parked
 * device in the holding organization.
 */
async function seed() {
  const f = await seedTwoPartners();
  const scan = '2026-12-01T10:00:00Z';
  const ids = await insertDevices([
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-both', managementPosture: posture(scan, { rmm: [
      { name: PRODUCT, status: 'installed', version: '4.0' }, { name: 'Other', status: 'active' }, { name: PRODUCT, status: 'active', version: '5.1' },
    ] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'p-installed', managementPosture: posture('2026-11-01T09:30:00.250Z', { rmm: [{ name: PRODUCT, status: 'installed', version: '10.2' }] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-unknown', managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'unknown' }] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-other', managementPosture: posture(scan, { rmm: [{ name: 'Other', status: 'active' }] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'p-absent', managementPosture: posture(scan, { mdm: [{ name: PRODUCT, status: 'active' }] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-empty', managementPosture: posture(scan, { rmm: [] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-never' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-decom', status: 'decommissioned', managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'active' }] }) },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-qs', isEphemeral: true, managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'active' }] }) },
    { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'p-orgb', managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'active', version: '2.0' }] }) },
    { orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'p-foreign', managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'active', version: '9.9' }] }) },
  ]);
  const [both, installed, unknown, other, absent, empty, never, decom, qs, orgB, foreign] = ids as [string, string, string, string, string, string, string, string, string, string, string];
  const parked = randomUUID();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'p-parked',
      status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0',
      managementPosture: posture(scan, { rmm: [{ name: PRODUCT, status: 'active' }] }) });
  });
  return { f, d: { both, installed, unknown, other, absent, empty, never, decom, qs, orgB, foreign, parked } };
}

/** The drill-down's rows as the projection's values, for comparison. */
const asPosture = (row: DrillRow): PostureValue => ({
  detected: true,
  status: row.detectionStatus,
  version: row.detectionVersion,
  scannedAt: row.collectedAt === null ? null : new Date(row.collectedAt).toISOString(),
});

/**
 * One drill-down (organization, product, status) and the list request that
 * replaces it: the same devices, each with the same detection.
 */
async function expectParity(caller: Caller, f: TwoPartners, orgId: string, status?: string) {
  const old = await drill(caller, { category: 'rmm', product: PRODUCT, orgId, ...(status ? { status } : {}) });
  const now = await list(caller, { scope: { orgIds: [orgId] }, include: include(status ? { status } : {}), filter: where(detectedTrue) });
  const label = `${orgId === f.p1.orgA ? 'orgA' : 'other'} ${status ?? 'any'}`;
  expect({ label, ids: [...now.ids].sort(), total: now.total }).toEqual({ label, ids: old.devices.map((row) => row.id).sort(), total: old.total });
  for (const row of old.devices) expect({ label, id: row.id, value: now.value[row.id] }).toEqual({ label, id: row.id, value: asPosture(row) });
  return { old, now };
}

describe('POST /devices/query: managementPosture projection', () => {
  runDb('values: the detection shown is active before installed before any other; a device without one is empty', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const all = await list(partner, { scope: { orgIds: [f.p1.orgA] }, include: include() });
    expect(all.total).toBe(7);
    expect(all.value[d.both]).toEqual({ detected: true, status: 'active', version: '5.1', scannedAt: '2026-12-01T10:00:00.000Z' });
    expect(all.value[d.installed]).toEqual({ detected: true, status: 'installed', version: '10.2', scannedAt: '2026-11-01T09:30:00.250Z' });
    expect(all.value[d.unknown]).toEqual({ detected: true, status: 'unknown', version: null, scannedAt: '2026-12-01T10:00:00.000Z' });
    for (const id of [d.other, d.absent, d.empty]) {
      expect(all.value[id]).toEqual({ detected: false, status: null, version: null, scannedAt: '2026-12-01T10:00:00.000Z' });
    }
    expect(all.value[d.never]).toEqual({ detected: false, status: null, version: null, scannedAt: null });

    const installedOnly = await list(partner, { scope: { orgIds: [f.p1.orgA] }, include: include({ status: 'installed' }) });
    expect(installedOnly.value[d.both]).toMatchObject({ detected: true, status: 'installed', version: '4.0' });
    expect(installedOnly.value[d.unknown]).toMatchObject({ detected: false, status: null });

    const without = await list(partner, { scope: { orgIds: [f.p1.orgA] } });
    expect(without.value[d.both]).toBeUndefined();
  });

  runDb('parity with the drill-down for partner, organization and site-restricted callers, by status', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const org = await orgCaller(f.p1.id, f.p1.orgA);
    const site = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    for (const status of [undefined, 'active', 'installed', 'unknown']) {
      await expectParity(partner, f, f.p1.orgA, status);
      await expectParity(partner, f, f.p1.orgB, status);
      await expectParity(org, f, f.p1.orgA, status);
      await expectParity(site, f, f.p1.orgA, status);
    }
    const { now: sited } = await expectParity(site, f, f.p1.orgA);
    expect(sited.ids.sort()).toEqual([d.both, d.unknown].sort());
    const { now: whole } = await expectParity(partner, f, f.p1.orgA);
    expect(whole.ids.sort()).toEqual([d.both, d.installed, d.unknown].sort());
    // An empty site allowlist: nothing on either.
    const none = await orgCaller(f.p1.id, f.p1.orgA, []);
    expect((await drill(none, { category: 'rmm', product: PRODUCT, orgId: f.p1.orgA })).total).toBe(0);
    expect((await list(none, { include: include(), filter: where(detectedTrue) })).total).toBe(0);
  });

  runDb('out-of-scope callers: another partner sees none of these devices; a foreign organization is 403 on both', async () => {
    const { f, d } = await seed();
    const foreignPartner = await partnerCaller(f.p2.id);
    const foreignList = await list(foreignPartner, { include: include(), filter: where(detectedTrue) });
    expect(foreignList.ids).toEqual([d.foreign]);
    expect(foreignList.value[d.foreign]).toMatchObject({ detected: true, version: '9.9' });
    await expectParity(foreignPartner, f, f.p2.orgC);

    const orgB = await orgCaller(f.p1.id, f.p1.orgB);
    expect((await orgB.get(`/management-posture/devices?${new URLSearchParams({ category: 'rmm', product: PRODUCT, orgId: f.p1.orgA })}`)).status).toBe(403);
    expect((await orgB.post(listQuery({ scope: { orgIds: [f.p1.orgA] }, include: include() }))).status).toBe(403);
    const unscoped = await list(orgB, { include: include(), filter: where(detectedTrue) });
    expect(unscoped.ids).toEqual([d.orgB]);
  });

  runDb('without devices:read neither the drill-down nor the list answers, so no projection value is returned', async () => {
    const { f } = await seed();
    for (const caller of [
      await partnerCaller(f.p1.id, [{ resource: 'alerts', action: 'read' }]),
      await orgCaller(f.p1.id, f.p1.orgA, undefined, [{ resource: 'alerts', action: 'read' }]),
    ]) {
      expect((await caller.get(`/management-posture/devices?${new URLSearchParams({ category: 'rmm', product: PRODUCT })}`)).status).toBe(403);
      const res = await caller.post(listQuery({ include: include() }));
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('managementPosture');
    }
  });

  runDb('population: Quick Support, decommissioned and parked devices are left out of both for partner and organization callers', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const org = await orgCaller(f.p1.id, f.p1.orgA);
    for (const caller of [partner, org]) {
      const old = await drill(caller, { category: 'rmm', product: PRODUCT });
      const now = await list(caller, { include: include(), filter: where(detectedTrue) });
      const oldIds = old.devices.map((row) => row.id);
      expect([...now.ids].sort()).toEqual([...oldIds].sort());
      for (const id of [d.qs, d.decom, d.parked]) {
        expect(oldIds).not.toContain(id);
        expect(now.ids).not.toContain(id);
      }
    }
    // The list never shows a parked device, even to a caller naming the holding organization.
    expect((await partner.post(listQuery({ scope: { orgIds: [f.p1.holding] }, include: include() }))).status).toBe(403);
    // Decommissioned devices are listed only on request, with their detection.
    const withDecom = await list(partner, { include: include(), filter: where(detectedTrue), includeDecommissioned: true });
    expect(withDecom.ids).toContain(d.decom);
    expect(withDecom.value[d.decom]).toMatchObject({ detected: true, status: 'active' });
  });

  runDb('the report\'s never-scanned and stale counts are the devices its two lists show', async () => {
    const { f, d } = await seed();
    const day = 24 * 60 * 60 * 1000;
    const recent = new Date(Date.now() - 2 * day).toISOString();
    const [fresh, untimed] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-fresh', managementPosture: posture(recent, { rmm: [] }) },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'p-untimed', managementPosture: posture('not a time', { rmm: [] }) },
    ]) as [string, string];
    const NEVER = { field: 'managementPosture.scannedAt', operator: 'isNull' };
    const STALE = { field: 'managementPosture.scannedAt', operator: 'notWithinLast', value: { amount: 7, unit: 'days' } };
    const noProduct = [{ name: 'managementPosture', args: { category: 'rmm' } }];
    const callers: Array<[Caller, string | undefined]> = [
      [await partnerCaller(f.p1.id), undefined],
      [await partnerCaller(f.p1.id), f.p1.orgA],
      [await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), f.p1.orgA],
    ];
    for (const [caller, orgId] of callers) {
      const res = await caller.get(`/management-posture/summary?category=rmm&stalenessDays=7${orgId ? `&orgId=${orgId}` : ''}`);
      expect(res.status).toBe(200);
      const { totals } = (await res.json() as { data: { totals: { neverScanned: number; stale: number } } }).data;
      const scope = orgId ? { scope: { orgIds: [orgId] } } : {};
      const never = await list(caller, { ...scope, include: noProduct, filter: where(NEVER) });
      const stale = await list(caller, { ...scope, include: noProduct, filter: where(STALE) });
      expect({ never: totals.neverScanned, stale: totals.stale }).toEqual({ never: never.total, stale: stale.total });
      expect([...never.ids].sort()).toEqual([d.never, untimed].sort());
      expect(stale.ids).toContain(d.both);
      expect(stale.ids).not.toContain(fresh);
      expect(stale.ids).not.toContain(d.decom);
    }
  });

  runDb('without a product, the detection shown is any product of the category', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const all = await list(partner, { scope: { orgIds: [f.p1.orgA] }, include: [{ name: 'managementPosture', args: { category: 'rmm' } }], filter: where(detectedTrue) });
    expect([...all.ids].sort()).toEqual([d.both, d.installed, d.unknown, d.other].sort());
    expect(all.value[d.other]).toMatchObject({ detected: true, status: 'active' });
  });

  runDb('sort keys order by status, version and scan time, blanks last in both directions', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const order = async (key: string, dir: 'asc' | 'desc') =>
      (await list(partner, { scope: { orgIds: [f.p1.orgA] }, include: include(), sort: { key, dir } })).ids;
    const blanks = [d.other, d.absent, d.empty, d.never];
    const tail = (dir: 'asc' | 'desc') => [...blanks].sort((a, b) => (dir === 'asc' ? a.localeCompare(b) : b.localeCompare(a)));

    expect(await order('managementPosture.status', 'asc')).toEqual([d.both, d.installed, d.unknown, ...tail('asc')]);
    expect(await order('managementPosture.status', 'desc')).toEqual([d.unknown, d.installed, d.both, ...tail('desc')]);
    // Natural order: 5.1 before 10.2; a detection without a version is blank.
    const versionBlanks = [d.unknown, ...blanks];
    const vtail = (dir: 'asc' | 'desc') => [...versionBlanks].sort((a, b) => (dir === 'asc' ? a.localeCompare(b) : b.localeCompare(a)));
    expect(await order('managementPosture.version', 'asc')).toEqual([d.both, d.installed, ...vtail('asc')]);
    expect(await order('managementPosture.version', 'desc')).toEqual([d.installed, d.both, ...vtail('desc')]);
    const scanned = await order('managementPosture.scannedAt', 'asc');
    expect(scanned[0]).toBe(d.installed);
    expect(scanned.at(-1)).toBe(d.never);
    const scannedDesc = await order('managementPosture.scannedAt', 'desc');
    expect(scannedDesc.slice(-2)).toEqual([d.installed, d.never]);
    expect(scannedDesc.slice(0, 5).sort()).toEqual([d.both, d.unknown, d.other, d.absent, d.empty].sort());

    const res = await partner.post(listQuery({ sort: { key: 'managementPosture.version', dir: 'asc' } }));
    expect(res.status).toBe(400);
  });

  runDb('filter fields match the projection\'s own values, the count agrees, and each needs the projection', async () => {
    const { f, d } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const scope = { orgIds: [f.p1.orgA] };
    const filtered = async (...conditions: unknown[]) => list(partner, { scope, include: include(), filter: where(...conditions) });

    const notDetected = await filtered({ field: 'managementPosture.detected', operator: 'equals', value: false });
    expect(notDetected.ids.sort()).toEqual([d.other, d.absent, d.empty, d.never].sort());
    expect(notDetected.total).toBe(4);
    for (const id of notDetected.ids) expect(notDetected.value[id]?.detected).toBe(false);

    const scannedNever = await filtered({ field: 'managementPosture.scannedAt', operator: 'isNull' });
    expect(scannedNever.ids).toEqual([d.never]);
    const before = await filtered({ field: 'managementPosture.scannedAt', operator: 'before', value: '2026-11-15T00:00:00Z' });
    expect(before.ids).toEqual([d.installed]);
    const after = await filtered(detectedTrue, { field: 'managementPosture.scannedAt', operator: 'after', value: '2026-11-15T00:00:00Z' });
    expect(after.ids.sort()).toEqual([d.both, d.unknown].sort());
    const recent = await filtered({ field: 'managementPosture.scannedAt', operator: 'withinLast', value: { amount: 36_500, unit: 'days' } });
    expect(recent.total).toBe(6);
    const stale = await filtered({ field: 'managementPosture.scannedAt', operator: 'notWithinLast', value: { amount: 1, unit: 'minutes' } });
    expect(stale.total).toBe(6);
    expect(stale.ids).not.toContain(d.never);

    for (const condition of [detectedTrue, { field: 'managementPosture.scannedAt', operator: 'isNull' }]) {
      expect((await partner.post(listQuery({ filter: where(condition) }))).status).toBe(400);
    }
    expect((await partner.post(listQuery({ include: include(), filter: where({ field: 'managementPosture.detected', operator: 'equals', value: 'yes' }) }))).status).toBe(400);
  });

  runDb('a collectedAt that is not an ISO date-time is never scanned, not an error', async () => {
    const f = await seedTwoPartners();
    const bad = await insertDevices(['not a time', 'infinity', 'now', 'epoch', '2026-12-01 10:00:00 BC'].map((collectedAt) => ({
      orgId: f.p1.orgA, siteId: f.p1.siteA1, managementPosture: { collectedAt, categories: { rmm: [{ name: PRODUCT, status: 'active' }] } } })));
    const partner = await partnerCaller(f.p1.id);
    const page = await list(partner, { include: include(), sort: { key: 'managementPosture.scannedAt', dir: 'desc' },
      filter: where({ field: 'managementPosture.scannedAt', operator: 'isNull' }) });
    expect([...page.ids].sort()).toEqual([...bad].sort());
    for (const id of bad) expect(page.value[id]).toEqual({ detected: true, status: 'active', version: null, scannedAt: null });
    expect((await list(partner, { include: include(), filter: where({ field: 'managementPosture.scannedAt', operator: 'isNotNull' }) })).total).toBe(0);
  });

  runDb('odd stored entries match nothing and never fail the request; equal statuses show the first the scan lists', async () => {
    const f = await seedTwoPartners();
    const odd = await insertDevices([
      { rmm: { name: PRODUCT, status: 'active' } },
      { rmm: PRODUCT },
      { rmm: [1, null, [{ name: PRODUCT, status: 'active' }]] },
      { rmm: [{ name: [PRODUCT, 'x'], status: 'active' }] },
      { rmm: [{ status: 'active' }, { name: PRODUCT }] },
      { rmm: [{ name: 5, status: 'active' }] },
    ].map((categories) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, managementPosture: { collectedAt: '2026-12-01T10:00:00Z', categories } })));
    const [first] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, managementPosture: posture('2026-12-01T10:00:00Z', { rmm: [
      { name: PRODUCT, status: 'installed', version: '1.0' }, { name: PRODUCT, status: 'installed', version: '2.0' },
    ] }) }]);
    const partner = await partnerCaller(f.p1.id);
    for (const key of ['managementPosture.status', 'managementPosture.version', 'managementPosture.scannedAt']) {
      const page = await list(partner, { include: include(), sort: { key, dir: 'asc' } });
      expect(page.total).toBe(7);
      if (key !== 'managementPosture.scannedAt') expect(page.ids[0], key).toBe(first); // every scan here has one time
      const [oddWithoutName] = odd.slice(4);
      for (const id of odd) {
        // An entry without a status still matches by name, as the drill-down's `ELSE` does.
        if (id === oddWithoutName) expect(page.value[id]).toMatchObject({ detected: true, status: null });
        else expect(page.value[id], `${key} ${id}`).toMatchObject({ detected: false, status: null, version: null });
      }
      expect(page.value[first!]).toMatchObject({ detected: true, status: 'installed', version: '1.0' });
    }
    const detected = await list(partner, { include: include(), filter: where(detectedTrue) });
    expect([...detected.ids].sort()).toEqual([first!, odd[4]!].sort());
    expect(detected.total).toBe(2);
  });

  runDb('class all: network and manual rows carry the empty value and sort last; targets name the device-reported fields', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1,
      managementPosture: posture('2026-12-01T10:00:00Z', { rmm: [{ name: PRODUCT, status: 'active', version: '1.0' }] }) }]);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [manual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    for (const key of ['managementPosture.status', 'managementPosture.version', 'managementPosture.scannedAt']) {
      for (const dir of ['asc', 'desc'] as const) {
        const res = await partner.post(listQuery({ class: 'all', include: include(), sort: { key, dir } }));
        expect(res.status, `${key} ${dir}`).toBe(200);
        const body = await res.json() as { data: Array<{ id: string; projections: { managementPosture: PostureValue } }> };
        expect(body.data[0]!.id, `${key} ${dir}`).toBe(agent);
        const byId = Object.fromEntries(body.data.map((row) => [row.id, row.projections.managementPosture]));
        expect(byId[net!]).toEqual({ detected: false, status: null, version: null, scannedAt: null });
        expect(byId[manual!]).toEqual({ detected: false, status: null, version: null, scannedAt: null });
      }
    }
    const filtered = await partner.post(listQuery({ class: 'all', include: include(), filter: where(detectedTrue) }));
    expect((await filtered.json() as { data: Array<{ id: string }> }).data.map((row) => row.id)).toEqual([agent]);

    const targets = await partner.post({
      query: listQuery({ include: include(), filter: where(detectedTrue, { field: 'managementPosture.scannedAt', operator: 'isNotNull' }) }),
      excluded: [], action: 'reboot',
    }, '/query/targets');
    expect(targets.status).toBe(200);
    const resolution = await targets.json() as { eligibleIds: string[]; deviceReportedFields: string[] };
    expect(resolution.eligibleIds).toEqual([agent]);
    expect([...resolution.deviceReportedFields].sort()).toEqual(['managementPosture.detected', 'managementPosture.scannedAt']);
  });
});
