/**
 * The `fleetFinding` projection of `POST /devices/query` (feature #13852 W6b)
 * against real Postgres as `breeze_app`, through the real auth middleware and
 * request RLS context: membership and its values, sorts and filters, and
 * parity with the finding drawer's endpoint (`GET /fleet/findings/:id`
 * members) for partner, organization, site-restricted and out-of-scope
 * callers.
 *
 * Population difference, pinned below: the drawer's endpoint lists Quick
 * Support and decommissioned members; the list never shows Quick Support
 * devices and shows decommissioned ones only with `includeDecommissioned`.
 * Neither shows a parked device (its holding organization's finding is not
 * readable through either).
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts --maxWorkers=1 src/__tests__/integration/deviceListFleetFindingProjection.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { devices, organizationUsers } from '../../db/schema';
import { fleetFindingDevices, fleetFindings } from '../../db/schema/fleetFindings';
import { deviceRoutes } from '../../routes/devices';
import { fleetFindingsRoutes } from '../../routes/fleetFindings';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import {
  insertDevices, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono().route('/devices', deviceRoutes).route('/fleet/findings', fleetFindingsRoutes);

interface Caller {
  list(body: Record<string, unknown>, path?: string): Promise<Response>;
  finding(id: string): Promise<Response>;
}

type Grant = { resource: string; action: string };
const ALL: Grant[] = [{ resource: '*', action: '*' }];

function callerFor(token: string): Caller {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    list: async (body, path = '/query') => app.request(`/devices${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    finding: async (id) => app.request(`/fleet/findings/${id}`, { headers }),
  };
}

async function token(userId: string, email: string, roleId: string, scope: 'partner' | 'organization', partnerId: string, orgId: string | null) {
  return createAccessToken({ sub: userId, email, roleId, orgId, partnerId, scope, mfa: false, aep: 1, mep: 1, sid: randomUUID() });
}

async function partnerCaller(partnerId: string, grants: Grant[] = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, email: `ff-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, grants);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return callerFor(await token(user.id, user.email, role.id, 'partner', partnerId, null));
}

/** An organization user; `siteIds` restricts it to those sites (an empty list: to none). */
async function orgCaller(partnerId: string, orgId: string, siteIds?: string[], grants: Grant[] = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `ff-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, grants);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(await token(user.id, user.email, role.id, 'organization', partnerId, orgId));
}

interface Member { deviceId: string; sourceKind?: string; firstSeenAt?: Date; lastSeenAt?: Date }

async function insertFinding(orgId: string, members: Member[], memberOrgId = orgId): Promise<string> {
  const id = randomUUID();
  const now = new Date('2026-12-10T12:00:00.000Z');
  await getTestDb().insert(fleetFindings).values({
    id, orgId, kind: 'reliability_offenders', semanticKey: `ff-test:${id}`, status: 'open', severity: 'warning',
    title: 'Reliability offenders', deviceCount: members.length, firstSeenAt: now, lastSeenAt: now,
  });
  if (members.length > 0) await addMembers(id, memberOrgId, members);
  return id;
}

async function addMembers(findingId: string, orgId: string, members: Member[]): Promise<void> {
  await getTestDb().insert(fleetFindingDevices).values(members.map((m) => ({
    findingId, orgId, deviceId: m.deviceId, sourceKind: m.sourceKind ?? 'device_reliability',
    firstSeenAt: m.firstSeenAt ?? new Date('2026-12-01T08:00:00.000Z'),
    lastSeenAt: m.lastSeenAt ?? new Date('2026-12-09T08:00:00.000Z'),
  })));
}

interface FindingValue { member: boolean; sourceKind: string | null; firstSeenAt: string | null; lastSeenAt: string | null }

async function page(caller: Caller, body: Record<string, unknown>, path?: string) {
  const res = await caller.list(listQuery(body), path);
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: Array<{ id: string; projections?: { fleetFinding?: FindingValue } }>; pagination: { total: number | null } };
  return {
    ids: json.data.map((row) => row.id),
    total: json.pagination.total,
    values: Object.fromEntries(json.data.map((row) => [row.id, row.projections?.fleetFinding])) as Record<string, FindingValue | undefined>,
  };
}

const include = (findingId: string) => [{ name: 'fleetFinding', args: { findingId } }];
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const isMember = { field: 'fleetFinding.member', operator: 'equals', value: true };
/** The drawer's member list as the list query asks for it: members only, the drawer's order. */
const membersQuery = (findingId: string, extra: Record<string, unknown> = {}) => ({
  include: include(findingId), filter: where(isMember), sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' }, ...extra,
});

type DrawerMember = { deviceId: string; sourceKind: string; firstSeenAt: string; lastSeenAt: string };

/** `GET /fleet/findings/:id` members, or null for its 404. */
async function drawerMembers(caller: Caller, findingId: string): Promise<DrawerMember[] | null> {
  const res = await caller.finding(findingId);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`expected 200 or 404, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { members: DrawerMember[] };
  return body.members.map(({ deviceId, sourceKind, firstSeenAt, lastSeenAt }) => ({ deviceId, sourceKind, firstSeenAt, lastSeenAt }));
}

/** The list's member rows in the drawer's shape. */
async function listMembers(caller: Caller, findingId: string, extra: Record<string, unknown> = {}): Promise<DrawerMember[]> {
  const result = await page(caller, membersQuery(findingId, extra));
  expect(result.total).toBe(result.ids.length);
  return result.ids.map((id) => {
    const value = result.values[id]!;
    expect(value.member).toBe(true);
    return { deviceId: id, sourceKind: value.sourceKind!, firstSeenAt: value.firstSeenAt!, lastSeenAt: value.lastSeenAt! };
  });
}

const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T08:30:00.123Z`);

/**
 * Organization A's finding: members a1, a2 (site A1) and a3 (site A2), with
 * distinct sources and times, and a non-member n1. Organization B's own
 * finding has member b1.
 */
async function seedFinding(f: TwoPartners) {
  const [a1, a2, a3, n1] = await insertDevices([
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-a1' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-a2' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'ff-a3' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-n1' },
  ]);
  const [b1] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'ff-b1' }]);
  const findingA = await insertFinding(f.p1.orgA, [
    { deviceId: a1!, sourceKind: 'log_correlation', firstSeenAt: at(1), lastSeenAt: at(5) },
    { deviceId: a2!, sourceKind: 'device_reliability', firstSeenAt: at(3), lastSeenAt: at(9) },
    { deviceId: a3!, sourceKind: 'metric_anomaly_episode', firstSeenAt: at(2), lastSeenAt: at(7) },
  ]);
  const findingB = await insertFinding(f.p1.orgB, [{ deviceId: b1!, firstSeenAt: at(4), lastSeenAt: at(6) }]);
  return { a1: a1!, a2: a2!, a3: a3!, n1: n1!, b1: b1!, findingA, findingB };
}

describe('POST /devices/query: fleetFinding projection', () => {
  runDb('one row per device with its member values; non-members carry the empty value', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const partner = await partnerCaller(f.p1.id);

    const all = await page(partner, { include: include(s.findingA), scope: { orgIds: [f.p1.orgA] }, sort: { key: 'hostname', dir: 'asc' } });
    expect({ ids: all.ids, total: all.total }).toEqual({ ids: [s.a1, s.a2, s.a3, s.n1], total: 4 });
    expect(all.values[s.a1]).toEqual({ member: true, sourceKind: 'log_correlation', firstSeenAt: at(1).toISOString(), lastSeenAt: at(5).toISOString() });
    expect(all.values[s.n1]).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });

    const members = await page(partner, { include: include(s.findingA), filter: where(isMember) });
    expect(new Set(members.ids)).toEqual(new Set([s.a1, s.a2, s.a3]));
    expect(members.total).toBe(3);

    const nonMembers = await page(partner, { include: include(s.findingA), filter: where({ ...isMember, value: false }), scope: { orgIds: [f.p1.orgA] } });
    expect({ ids: nonMembers.ids, total: nonMembers.total }).toEqual({ ids: [s.n1], total: 1 });

    expect((await page(partner, { scope: { orgIds: [f.p1.orgA] } })).values[s.a1]).toBeUndefined();
  });

  runDb('sorts by last seen, first seen and source; non-members last in both directions', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const partner = await partnerCaller(f.p1.id);
    const sorted = async (key: string, dir: 'asc' | 'desc') =>
      (await page(partner, { include: include(s.findingA), scope: { orgIds: [f.p1.orgA, f.p1.orgB] }, sort: { key, dir } })).ids;

    expect((await sorted('fleetFinding.lastSeenAt', 'desc')).slice(0, 3)).toEqual([s.a2, s.a3, s.a1]);
    for (const dir of ['asc', 'desc'] as const) {
      const last = (await sorted('fleetFinding.lastSeenAt', dir)).slice(3);
      expect(new Set(last)).toEqual(new Set([s.n1, s.b1]));
    }
    expect((await sorted('fleetFinding.lastSeenAt', 'asc')).slice(0, 3)).toEqual([s.a1, s.a3, s.a2]);
    expect((await sorted('fleetFinding.firstSeenAt', 'asc')).slice(0, 3)).toEqual([s.a1, s.a3, s.a2]);
    expect((await sorted('fleetFinding.firstSeenAt', 'desc')).slice(0, 3)).toEqual([s.a2, s.a3, s.a1]);
    expect((await sorted('fleetFinding.sourceKind', 'asc')).slice(0, 3)).toEqual([s.a2, s.a1, s.a3]);
    expect(new Set((await sorted('fleetFinding.sourceKind', 'desc')).slice(3))).toEqual(new Set([s.n1, s.b1]));
  });

  runDb('filters on source; each field and sort key is a 400 without the projection; bad args are a 400', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const partner = await partnerCaller(f.p1.id);

    const equals = await page(partner, { include: include(s.findingA), filter: where({ field: 'fleetFinding.sourceKind', operator: 'equals', value: 'log_correlation' }) });
    expect({ ids: equals.ids, total: equals.total }).toEqual({ ids: [s.a1], total: 1 });
    const inList = await page(partner, {
      include: include(s.findingA), sort: { key: 'hostname', dir: 'asc' },
      filter: where({ field: 'fleetFinding.sourceKind', operator: 'in', value: ['log_correlation', 'metric_anomaly_episode'] }),
    });
    expect({ ids: inList.ids, total: inList.total }).toEqual({ ids: [s.a1, s.a3], total: 2 });

    for (const body of [
      { filter: where(isMember) },
      { filter: where({ field: 'fleetFinding.sourceKind', operator: 'equals', value: 'log_correlation' }) },
      { sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' } },
      { include: include(s.findingA), filter: where({ ...isMember, value: 'yes' }) },
      { include: include(s.findingA), filter: where({ field: 'fleetFinding.sourceKind', operator: 'notEquals', value: 'x' }) },
    ]) {
      expect((await partner.list(listQuery(body))).status, JSON.stringify(body)).toBe(400);
    }
    const bad = await partner.list(listQuery({ include: [{ name: 'fleetFinding', args: { findingId: 'not-a-uuid' } }] }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } });
  });

  runDb('a device moved out of the finding\'s organization is not a member, in the list or the drawer', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    await getTestDb().update(devices).set({ orgId: f.p1.orgB, siteId: f.p1.siteB1 }).where(eq(devices.id, s.a1));
    const partner = await partnerCaller(f.p1.id);

    expect(new Set((await listMembers(partner, s.findingA)).map((m) => m.deviceId))).toEqual(new Set([s.a2, s.a3]));
    expect(new Set((await drawerMembers(partner, s.findingA))!.map((m) => m.deviceId))).toEqual(new Set([s.a2, s.a3]));
    const moved = await page(partner, { include: include(s.findingA), scope: { orgIds: [f.p1.orgB] }, filter: where({ field: 'hostname', operator: 'equals', value: 'ff-a1' }) });
    expect(moved.values[s.a1]).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });
  });

  // Moving a device re-tenants its member rows, which the finding's own pin then
  // leaves out. This is the other pin: a member row still in the finding's
  // organization does not count for a device in another one.
  runDb('a member row left in the finding\'s organization is no membership for a device of another one', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    await getTestDb().update(devices).set({ orgId: f.p1.orgB, siteId: f.p1.siteB1 }).where(eq(devices.id, s.a1));
    await getTestDb().update(fleetFindingDevices).set({ orgId: f.p1.orgA }).where(eq(fleetFindingDevices.deviceId, s.a1));
    const left = await getTestDb().select({ orgId: fleetFindingDevices.orgId }).from(fleetFindingDevices).where(eq(fleetFindingDevices.deviceId, s.a1));
    expect(left).toEqual([{ orgId: f.p1.orgA }]);
    const partner = await partnerCaller(f.p1.id);

    expect((await listMembers(partner, s.findingA)).map((m) => m.deviceId)).toEqual([s.a2, s.a3]);
    const source = await page(partner, { include: include(s.findingA), filter: where({ field: 'fleetFinding.sourceKind', operator: 'equals', value: 'log_correlation' }) });
    expect({ ids: source.ids, total: source.total }).toEqual({ ids: [], total: 0 });
    const sorted = await page(partner, { include: include(s.findingA), sort: { key: 'fleetFinding.lastSeenAt', dir: 'asc' } });
    expect(sorted.ids.slice(0, 2)).toEqual([s.a3, s.a2]);
    expect(sorted.values[s.a1]).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });
  });

  runDb('several conditions on the finding, with AND and OR and beside other fields, list what each says', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    // a1 leaves the finding's organization: from here on it is no member, whatever else a filter says.
    await getTestDb().update(devices).set({ orgId: f.p1.orgB, siteId: f.p1.siteB1 }).where(eq(devices.id, s.a1));
    const partner = await partnerCaller(f.p1.id);
    const notMember = { ...isMember, value: false };
    const source = (...value: string[]) => ({ field: 'fleetFinding.sourceKind', operator: 'in', value });
    const host = (value: string) => ({ field: 'hostname', operator: 'equals', value });
    const or = (...conditions: unknown[]) => ({ operator: 'OR', conditions });
    const cases: Array<[string, unknown, string[]]> = [
      ['AND of both fields', where(isMember, source('device_reliability', 'log_correlation')), [s.a2]],
      ['AND that contradicts itself', where(isMember, notMember), []],
      ['a source and not a member', where(notMember, source('device_reliability')), []],
      ['OR of both fields', or(source('metric_anomaly_episode'), isMember), [s.a2, s.a3]],
      ['OR of a member and a non-member', or(isMember, notMember), [s.a1, s.a2, s.a3, s.b1, s.n1]],
      ['OR with a field of the device', or(source('device_reliability'), host('ff-n1')), [s.a2, s.n1]],
      ['AND with a field of the device', where(notMember, host('ff-a1')), [s.a1]],
      ['an AND inside an OR', or(where(isMember, host('ff-a3')), where(notMember, host('ff-b1'))), [s.a3, s.b1]],
      ['an OR inside an AND', where(or(source('device_reliability'), source('metric_anomaly_episode')), { ...isMember, operator: 'notEquals', value: false }, or(host('ff-a3'), host('ff-a1'))), [s.a3]],
    ];
    for (const [name, filter, ids] of cases) {
      const result = await page(partner, { include: include(s.findingA), filter, sort: { key: 'hostname', dir: 'asc' } });
      expect({ name, ids: new Set(result.ids), total: result.total }).toEqual({ name, ids: new Set(ids), total: ids.length });
    }
  });

  runDb('parity with the drawer\'s members for partner, organization and site-restricted callers', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const callers: Array<[string, Caller]> = [
      ['partner', await partnerCaller(f.p1.id)],
      ['organization', await orgCaller(f.p1.id, f.p1.orgA)],
      ['site A1', await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1])],
      ['site A2', await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA2])],
    ];
    const expected: Record<string, string[]> = {
      partner: [s.a2, s.a3, s.a1], organization: [s.a2, s.a3, s.a1], 'site A1': [s.a2, s.a1], 'site A2': [s.a3],
    };
    for (const [name, caller] of callers) {
      const drawer = await drawerMembers(caller, s.findingA);
      const list = await listMembers(caller, s.findingA);
      expect({ name, ids: list.map((m) => m.deviceId) }).toEqual({ name, ids: expected[name] });
      // The drawer orders its members by last seen, newest first: the list's sort.
      expect({ name, list }).toEqual({ name, list: drawer });
    }
  });

  runDb('a finding outside the caller\'s scope yields no rows and reads like an id that names nothing', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const [c1] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'ff-c1' }]);
    const findingC = await insertFinding(f.p2.orgC, [{ deviceId: c1! }]);
    const unknown = randomUUID();
    const cases: Array<[string, Caller, string]> = [
      ['other partner, partner caller', await partnerCaller(f.p1.id), findingC],
      ['other organization', await orgCaller(f.p1.id, f.p1.orgB), s.findingA],
      ['empty site allowlist', await orgCaller(f.p1.id, f.p1.orgA, []), s.findingA],
      ['members outside the caller\'s sites', await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA2]), (await insertFinding(f.p1.orgA, [{ deviceId: s.a1 }]))],
      ['other partner, organization caller', await orgCaller(f.p2.id, f.p2.orgC), s.findingA],
    ];
    for (const [name, caller, findingId] of cases) {
      expect({ name, drawer: await drawerMembers(caller, findingId) }).toEqual({ name, drawer: null });
      const scoped = await page(caller, membersQuery(findingId));
      expect({ name, ids: scoped.ids, total: scoped.total }).toEqual({ name, ids: [], total: 0 });
      // Without the member filter every listed row reads as no member, exactly as for an unknown id.
      const shown = await page(caller, { include: include(findingId), sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' } });
      const none = await page(caller, { include: include(unknown), sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' } });
      expect({ name, shown }).toEqual({ name, shown: none });
      for (const value of Object.values(shown.values)) expect(value).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });
      // Every listed device is a non-member, as for an unknown id.
      for (const nonMember of [{ ...isMember, value: false }, { ...isMember, operator: 'notEquals' }]) {
        const outside = await page(caller, { include: include(findingId), filter: where(nonMember), sort: { key: 'hostname', dir: 'asc' } });
        const unknownNon = await page(caller, { include: include(unknown), filter: where(nonMember), sort: { key: 'hostname', dir: 'asc' } });
        const unfiltered = await page(caller, { include: include(unknown), sort: { key: 'hostname', dir: 'asc' } });
        expect({ name, ids: outside.ids, total: outside.total }).toEqual({ name, ids: unknownNon.ids, total: unknownNon.total });
        expect({ name, ids: outside.ids, total: outside.total }).toEqual({ name, ids: unfiltered.ids, total: unfiltered.total });
      }
    }
  });

  runDb('a caller who cannot read devices gets no projection values', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const noRead = await orgCaller(f.p1.id, f.p1.orgA, undefined, [{ resource: 'alerts', action: 'read' }]);
    expect((await noRead.finding(s.findingA)).status).toBe(403);
    const res = await noRead.list(listQuery(membersQuery(s.findingA)));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(s.a1);
  });

  runDb('population: the drawer lists Quick Support and decommissioned members, the list does not; neither shows parked devices', async () => {
    const f = await seedTwoPartners();
    const [kept, quick, retired] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-kept' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-quick', isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-retired', status: 'decommissioned' },
    ]);
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'ff-parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    const findingA = await insertFinding(f.p1.orgA, [{ deviceId: kept!, lastSeenAt: at(9) }, { deviceId: quick!, lastSeenAt: at(8) }, { deviceId: retired!, lastSeenAt: at(7) }]);
    const findingHolding = await insertFinding(f.p1.holding, [{ deviceId: parked }]);
    const partner = await partnerCaller(f.p1.id);

    expect((await drawerMembers(partner, findingA))!.map((m) => m.deviceId)).toEqual([kept, quick, retired]);
    expect((await listMembers(partner, findingA)).map((m) => m.deviceId)).toEqual([kept]);
    expect((await listMembers(partner, findingA, { includeDecommissioned: true })).map((m) => m.deviceId)).toEqual([kept, retired]);
    // A parked device belongs to the holding organization, whose finding neither endpoint shows.
    expect(await drawerMembers(partner, findingHolding)).toBeNull();
    expect(await listMembers(partner, findingHolding)).toEqual([]);
  });

  runDb('class all: network rows carry the empty value and sort last; targets and export take the projection', async () => {
    const f = await seedTwoPartners();
    const s = await seedFinding(f);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ff-net' }]);
    const partner = await partnerCaller(f.p1.id);

    const res = await partner.list(listQuery({ class: 'all', include: include(s.findingA), scope: { orgIds: [f.p1.orgA] }, sort: { key: 'fleetFinding.lastSeenAt', dir: 'desc' } }));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<{ id: string; rowId: string; projections?: { fleetFinding?: FindingValue } }> };
    expect(body.data.slice(0, 3).map((row) => row.id)).toEqual([s.a2, s.a3, s.a1]);
    const netRow = body.data.find((row) => row.id === net);
    expect(netRow?.projections?.fleetFinding).toEqual({ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null });
    expect(body.data.slice(3).map((row) => row.id)).toContain(net);

    const targets = await partner.list({ query: listQuery(membersQuery(s.findingA)), action: 'reboot', excluded: [] }, '/query/targets');
    expect(targets.status).toBe(200);
    const resolution = await targets.json() as { eligibleIds: string[]; eligibleCount: number; deviceReportedFields: string[] };
    expect(new Set(resolution.eligibleIds)).toEqual(new Set([s.a1, s.a2, s.a3]));
    expect(resolution.deviceReportedFields).toEqual(['fleetFinding.member']);

    const csv = await partner.list({ query: listQuery(membersQuery(s.findingA)), columns: ['hostname'] }, '/query/export');
    expect(csv.status).toBe(200);
    const lines = (await csv.text()).trim().split('\n').slice(1).map((line) => line.split(',')[0]!.replace(/^"|"$/g, ''));
    expect(lines).toEqual(['ff-a2', 'ff-a3', 'ff-a1']);
  });
});
