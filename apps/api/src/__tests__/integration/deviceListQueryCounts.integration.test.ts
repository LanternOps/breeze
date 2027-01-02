/**
 * `POST /devices/query/counts` (feature #13852) against real Postgres as
 * `breeze_app`, through the real auth middleware and request RLS context: the
 * OneDrive page's four tiles are counts over the device set its list shows.
 * Each tile equals the list's total under the matching quick filter, over a
 * fleet with a decommissioned device, a Quick Support device, a parked device,
 * a device with no reported state, a device whose folder map and lists were
 * stored as unknown (JSON null), and devices of another organization and of
 * another partner; another organization's devices are never counted, by the
 * app layer or, without it, by RLS.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListQueryCounts.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { DeviceListQueryInput } from '@breeze/shared';
import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { devices, onedriveDeviceState, softwareInventory } from '../../db/schema';
import { readDeviceListCounts } from '../../services/deviceListQuery/counts';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { createAccessToken } from '../../services/jwt';
import { assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { app, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface State {
  signedIn?: boolean;
  kfm?: Record<string, string>;
  drift?: Array<Record<string, unknown>>;
  /** The organization stamped on the row; the device's own by default. */
  orgId?: string;
}

async function report(deviceId: string, orgId: string, state: State = {}): Promise<void> {
  await getTestDb().insert(onedriveDeviceState).values({
    deviceId,
    orgId: state.orgId ?? orgId,
    signedIn: state.signedIn ?? false,
    filesOnDemandOn: false,
    oneDriveVersion: null,
    kfmFolderStates: state.kfm ?? {},
    mountedLibraries: [],
    entitledLibraries: [],
    signedInUpns: [],
    driftEntries: state.drift ?? [],
    lastReportedAt: new Date('2026-12-10T08:00:00.000Z'),
  });
}

/** A parked device: in the partner's holding organization, admitted as enrollment does. */
async function insertParked(f: TwoPartners): Promise<string> {
  const parked = randomUUID();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'cnt-parked',
      status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
  });
  return parked;
}

// What the OneDrive page sends (apps/web/src/components/onedrive/onedriveDeviceList.tsx):
// its include, its locked preset, and the quick filter behind each tile.
const include = [{ name: 'onedrive', args: {} }];
const REPORTED = { field: 'onedrive.reported', operator: 'equals', value: true };
const QUICK = {
  signedIn: { field: 'onedrive.signedIn', operator: 'equals', value: true },
  notSignedIn: { field: 'onedrive.signedIn', operator: 'equals', value: false },
  kfmProtected: { field: 'onedrive.kfmProtected', operator: 'equals', value: true },
  kfmGap: { field: 'onedrive.kfmProtected', operator: 'equals', value: false },
  withDrift: { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 },
} as const;
const TILES = ['signedIn', 'kfmProtected', 'withDrift'] as const;
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

/** The page's query for the switcher's scope: one organization, or every one the caller reaches. */
const pageQuery = (orgId?: string) => listQuery({ scope: orgId ? { orgIds: [orgId] } : {}, include, filter: where(REPORTED), pageSize: 25 });

const countsBody = (orgId?: string) => ({
  query: pageQuery(orgId),
  counts: [{ key: 'total' }, ...TILES.map((key) => ({ key, filter: where(QUICK[key]) }))],
});

async function tiles(caller: Caller, orgId?: string): Promise<Record<string, number>> {
  const res = await caller.post(countsBody(orgId), '/query/counts');
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return (await res.json() as { counts: Record<string, number> }).counts;
}

/** The list the page shows under one quick filter (none: the preset alone): its total and ids. */
async function listed(caller: Caller, orgId: string | undefined, condition?: unknown): Promise<{ ids: string[]; total: number | null }> {
  const base = pageQuery(orgId);
  const res = await caller.post({ ...base, pageSize: 200, filter: condition ? where(REPORTED, condition) : where(REPORTED) });
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { data: Array<{ id: string }>; pagination: { total: number | null } };
  return { ids: body.data.map((row) => row.id).sort(), total: body.pagination.total };
}

async function seedFleet(f: TwoPartners) {
  const [protectedA, gapA, unknownA, unreportedA, decommissioned, quickSupport, otherOrg, otherPartner, moved] = await insertDevices([
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-protected' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'cnt-gap' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-unknown' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-unreported' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-decom', status: 'decommissioned' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-qs', isEphemeral: true },
    { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'cnt-org-b' },
    { orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'cnt-partner-2' },
    { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-moved' },
  ]);
  const parked = await insertParked(f);
  const everything: State = { signedIn: true, kfm: { Desktop: 'redirected' }, drift: [{ reason: 'notMounted' }] };
  // Signed in, every folder redirected, one drift entry.
  await report(protectedA!, f.p1.orgA, everything);
  // Not signed in, one folder of two redirected, no drift.
  await report(gapA!, f.p1.orgA, { signedIn: false, kfm: { Desktop: 'redirected', Documents: 'notRedirected' } });
  // Signed in; folder map and lists over the heartbeat's bounds, stored as unknown below.
  await report(unknownA!, f.p1.orgA, { signedIn: true });
  await getTestDb().execute(sql`UPDATE onedrive_device_state SET kfm_folder_states = 'null'::jsonb, mounted_libraries = 'null'::jsonb,
    entitled_libraries = 'null'::jsonb, drift_entries = 'null'::jsonb WHERE device_id = ${unknownA!}::uuid`);
  // Devices the list never shows (decommissioned: only on request), each reporting everything.
  await report(decommissioned!, f.p1.orgA, everything);
  await report(quickSupport!, f.p1.orgA, everything);
  await report(parked, f.p1.holding, everything);
  // A device moved into org A whose state row still carries org B.
  await report(moved!, f.p1.orgA, { ...everything, orgId: f.p1.orgB });
  // Other tenants, each reporting everything.
  await report(otherOrg!, f.p1.orgB, everything);
  await report(otherPartner!, f.p2.orgC, everything);
  return {
    protectedA: protectedA!, gapA: gapA!, unknownA: unknownA!, unreportedA: unreportedA!, decommissioned: decommissioned!,
    quickSupport: quickSupport!, parked, otherOrg: otherOrg!, otherPartner: otherPartner!, moved: moved!,
  };
}

describe('POST /devices/query/counts: the OneDrive tiles count what the list shows', () => {
  runDb('each tile equals the list total under its quick filter; the list\'s exclusions and unknown values are not counted', async () => {
    const f = await seedTwoPartners();
    const d = await seedFleet(f);
    const partner = await partnerCaller(f.p1.id);

    // The switcher on organization A.
    const a = await tiles(partner, f.p1.orgA);
    expect(a).toEqual({ total: 3, signedIn: 2, kfmProtected: 1, withDrift: 1 });
    const shown = await listed(partner, f.p1.orgA);
    expect(shown).toEqual({ ids: [d.protectedA, d.gapA, d.unknownA].sort(), total: a.total });
    for (const key of TILES) {
      const list = await listed(partner, f.p1.orgA, QUICK[key]);
      expect(list.total, key).toBe(a[key]);
      expect(list.ids, key).toHaveLength(a[key]!);
    }
    // Unknown is neither protected, nor a gap, nor drifting: the gap quick filter
    // lists the gap device only, so protected + gap is less than the total.
    expect((await listed(partner, f.p1.orgA, QUICK.kfmGap)).ids).toEqual([d.gapA]);
    expect((await listed(partner, f.p1.orgA, QUICK.withDrift)).ids).toEqual([d.protectedA]);
    expect((await listed(partner, f.p1.orgA, QUICK.signedIn)).ids).toEqual([d.protectedA, d.unknownA].sort());

    // Every organization the partner reaches: org B's device too, nothing of partner 2.
    const all = await tiles(partner);
    expect(all).toEqual({ total: 4, signedIn: 3, kfmProtected: 2, withDrift: 2 });
    expect((await listed(partner, undefined)).total).toBe(all.total);
    for (const key of TILES) expect((await listed(partner, undefined, QUICK[key])).total, `all ${key}`).toBe(all[key]);

    // Never counted, whatever the tile: Quick Support, parked, decommissioned, moved, unreported.
    const counted = new Set((await listed(partner, undefined)).ids);
    for (const id of [d.quickSupport, d.parked, d.decommissioned, d.moved, d.unreportedA, d.otherPartner]) expect(counted.has(id), id).toBe(false);
  });

  runDb('decommissioned devices count only when the list asks for them, as the list', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);
    const partner = await partnerCaller(f.p1.id);
    const body = countsBody(f.p1.orgA);
    const res = await partner.post({ ...body, query: { ...body.query, includeDecommissioned: true } }, '/query/counts');
    expect(res.status).toBe(200);
    expect((await res.json() as { counts: Record<string, number> }).counts).toEqual({ total: 4, signedIn: 3, kfmProtected: 2, withDrift: 2 });
  });

  runDb('another organization\'s devices are not counted: organization, site-restricted and other-partner callers', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);

    const orgA = await orgCaller(f.p1.id, f.p1.orgA);
    expect(await tiles(orgA)).toEqual({ total: 3, signedIn: 2, kfmProtected: 1, withDrift: 1 });
    // Naming another organization is the list's 403, not a count of it.
    const named = await orgA.post(countsBody(f.p1.orgB), '/query/counts');
    expect(named.status).toBe(403);
    expect(await named.json()).toMatchObject({ code: 'ACCESS_DENIED' });

    // Site A2 holds the gap device only.
    const siteA2 = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA2]);
    expect(await tiles(siteA2)).toEqual({ total: 1, signedIn: 0, kfmProtected: 0, withDrift: 0 });
    const noSites = await orgCaller(f.p1.id, f.p1.orgA, []);
    expect(await tiles(noSites)).toEqual({ total: 0, signedIn: 0, kfmProtected: 0, withDrift: 0 });

    const partner2 = await partnerCaller(f.p2.id);
    expect(await tiles(partner2)).toEqual({ total: 1, signedIn: 1, kfmProtected: 1, withDrift: 1 });
    expect((await partner2.post(countsBody(f.p1.orgA), '/query/counts')).status).toBe(403);
  });

  runDb('class all: each count is the list\'s total over agents, network and manual assets for the same filter', async () => {
    const f = await seedTwoPartners();
    const [reported] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-mix-a1' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-mix-a2' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'other-a3' },
    ]);
    await report(reported!, f.p1.orgA, { signedIn: true });
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'cnt-mix-net' }, { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'other-net' }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'cnt-mix-man' }]);
    const partner = await partnerCaller(f.p1.id);
    const filters: Record<string, unknown> = {
      mix: where({ field: 'hostname', operator: 'contains', value: 'cnt-mix' }),
      reported: where(REPORTED),
      signedIn: where(QUICK.signedIn),
    };
    const query = listQuery({ class: 'all', include, scope: { orgIds: [f.p1.orgA] }, pageSize: 25 });
    const res = await partner.post({ query, counts: [{ key: 'total' }, ...Object.entries(filters).map(([key, filter]) => ({ key, filter }))] }, '/query/counts');
    expect(res.status).toBe(200);
    const { counts } = await res.json() as { counts: Record<string, number> };
    expect(counts.total).toBe(6);
    expect(counts.reported).toBe(1);
    expect(counts.signedIn).toBe(1);
    const list = async (filter?: unknown) => {
      const page = await partner.post({ ...query, pageSize: 200, ...(filter ? { filter } : {}) });
      expect(page.status).toBe(200);
      return (await page.json() as { pagination: { total: number } }).pagination.total;
    };
    expect(await list()).toBe(counts.total);
    for (const [key, filter] of Object.entries(filters)) expect(await list(filter), key).toBe(counts[key]);
  });

  runDb('a request at the whole budget runs on Postgres with class all; one value more is 400', async () => {
    const f = await seedTwoPartners();
    const [match] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'budget-0' }]);
    expect(match).toBeDefined();
    const partner = await partnerCaller(f.p1.id);
    const names = (n: number, tag: string) => Array.from({ length: n }, (_, i) => (i === 0 ? 'budget-0' : `${tag}-${i}`));
    const inList = (n: number, tag: string) => ({ field: 'hostname', operator: 'in', value: names(n, tag) });
    const body = (last: number) => ({
      query: listQuery({ class: 'all', scope: { orgIds: [f.p1.orgA] }, filter: where(inList(500, 'b')), pageSize: 25 }),
      counts: [
        { key: 'a', filter: where(inList(500, 'a')) },
        { key: 'b', filter: where(inList(500, 'c')) },
        { key: 'c', filter: where(inList(last, 'd')) },
        ...Array.from({ length: 5 }, (_, i) => ({ key: `e${i}`, filter: where({ field: 'hostname', operator: 'equals', value: 'budget-0' }) })),
      ],
    });
    const res = await partner.post(body(495), '/query/counts');
    expect(res.status).toBe(200);
    expect((await res.json() as { counts: Record<string, number> }).counts).toEqual({ a: 1, b: 1, c: 1, e0: 1, e1: 1, e2: 1, e3: 1, e4: 1 });
    const over = await partner.post(body(496), '/query/counts');
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts'] } });
  });

  runDb('a group named only in a count\'s filter is checked as the list checks it: unknown is the 404', async () => {
    const f = await seedTwoPartners();
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post({
      query: pageQuery(),
      counts: [{ key: 'total' }, { key: 'inGroup', filter: where({ field: 'groupId', operator: 'in', value: [randomUUID()] }) }],
    }, '/query/counts');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'DEVICE_GROUP_NOT_FOUND' });
  });

  runDb('RLS alone keeps another organization out when the app layer adds no organization condition', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);
    // An auth with no organization condition: only the request's RLS context
    // (organization A) stands between the count and org B and partner 2.
    const auth = {
      scope: 'organization', orgId: f.p1.orgA, partnerId: f.p1.id, partnerOrgAccess: undefined,
      accessibleOrgIds: [f.p1.orgA], canAccessOrg: () => true, orgCondition: () => undefined,
    } as unknown as DeviceListAuth;
    const body = countsBody();
    const result = await runOutsideDbContext(() => withDbAccessContext(
      { scope: 'organization', orgId: f.p1.orgA, accessibleOrgIds: [f.p1.orgA], accessiblePartnerIds: [], userId: null },
      () => readDeviceListCounts(auth, undefined, body.query as DeviceListQueryInput, body.counts as never),
    ));
    expect(result.counts).toEqual({ total: 3, signedIn: 2, kfmProtected: 1, withDrift: 1 });
  });

  runDb('a caller without devices:read gets no counts, as the list', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);
    const user = await createUser({ partnerId: f.p1.id, email: `cnt-noread-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId: f.p1.id });
    await grantRolePermissions(role.id, [{ resource: 'alerts', action: 'read' }]);
    await assignUserToPartner(user.id, f.p1.id, role.id, 'all');
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId: f.p1.id, scope: 'partner', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
    const post = (path: string, body: unknown) => app.request(`/devices${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post('/query', pageQuery())).status).toBe(403);
    expect((await post('/query/counts', countsBody())).status).toBe(403);
  });
});

describe('POST /devices/query and /query/counts: a one-item list where one value is expected', () => {
  // A stored rule keeps its list when its operator changes (an `in` switched to
  // `equals` keeps ['online']), and the Devices list sends stored rules inline.
  runDb('each single-value operator answers the same devices for [value] as for value, on the list and on counts', async () => {
    const f = await seedTwoPartners();
    const now = Date.now();
    const day = 86_400_000;
    const [alpha, beta, gamma] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'op-alpha', status: 'online', uptimeSeconds: 100, workloadRuntimes: ['docker'], lastSeenAt: new Date(now - 3 * day), pendingReboot: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'op-beta', status: 'offline', uptimeSeconds: 200, workloadRuntimes: ['docker', 'podman'], lastSeenAt: new Date(now - 10 * day) },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'op-gamma', status: 'online', uptimeSeconds: 300, workloadRuntimes: [], lastSeenAt: new Date(now) },
    ]);
    await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'op-org-b' }]);
    await getTestDb().insert(softwareInventory).values([{ orgId: f.p1.orgA, deviceId: alpha!, name: 'Example Browser', version: '1.0', vendor: 'Example' }]);
    const names = new Map([[alpha!, 'alpha'], [beta!, 'beta'], [gamma!, 'gamma']]);
    const caller = await partnerCaller(f.p1.id);
    const scope = { orgIds: [f.p1.orgA] };

    const cases: Array<[string, string, unknown, string[]]> = [
      ['hostname', 'equals', 'op-alpha', ['alpha']],
      ['hostname', 'notEquals', 'op-alpha', ['beta', 'gamma']],
      ['hostname', 'contains', 'alp', ['alpha']],
      ['hostname', 'notContains', 'alp', ['beta', 'gamma']],
      ['hostname', 'startsWith', 'op-b', ['beta']],
      ['hostname', 'endsWith', 'mma', ['gamma']],
      ['hostname', 'matches', '^op-(a|b)', ['alpha', 'beta']],
      ['status', 'equals', 'online', ['alpha', 'gamma']],
      ['status', 'notEquals', 'online', ['beta']],
      ['uptimeSeconds', 'equals', 200, ['beta']],
      ['uptimeSeconds', 'notEquals', 200, ['alpha', 'gamma']],
      ['uptimeSeconds', 'greaterThan', 200, ['gamma']],
      ['uptimeSeconds', 'greaterThanOrEquals', 200, ['beta', 'gamma']],
      ['uptimeSeconds', 'lessThan', 200, ['alpha']],
      ['uptimeSeconds', 'lessThanOrEquals', 200, ['alpha', 'beta']],
      ['lastSeenAt', 'before', new Date(now - 5 * day).toISOString(), ['beta']],
      ['lastSeenAt', 'after', new Date(now - 5 * day).toISOString(), ['alpha', 'gamma']],
      ['daysSinceLastSeen', 'greaterThan', 5, ['beta']],
      // Whole days (#16141): "is 0" is a device seen today, "is 3" one seen three days ago.
      ['daysSinceLastSeen', 'equals', 0, ['gamma']],
      ['daysSinceLastSeen', 'equals', 3, ['alpha']],
      ['daysSinceLastSeen', 'notEquals', 3, ['beta', 'gamma']],
      ['daysSinceEnrolled', 'equals', 0, ['alpha', 'beta', 'gamma']],
      ['siteId', 'equals', f.p1.siteA2, ['beta']],
      ['workloadRuntimes', 'contains', 'podman', ['beta']],
      ['software.installed', 'contains', 'Browser', ['alpha']],
      ['software.installed', 'equals', 'Example Browser', ['alpha']],
      ['software.notInstalled', 'equals', 'Example Browser', ['beta', 'gamma']],
      ['software.vendor', 'equals', 'Example', ['alpha']],
      ['system.rebootRequired', 'equals', 'yes', ['alpha']],
      ['system.rebootRequired', 'equals', 'no', ['beta', 'gamma']],
      ['system.rebootRequired', 'notEquals', 'no', ['alpha']],
      ['patches.pending', 'equals', 'no', ['alpha', 'beta', 'gamma']],
    ];
    for (const [field, operator, value, expected] of cases) {
      const filter = (v: unknown) => where({ field, operator, value: v });
      const listed = async (v: unknown) => {
        const res = await caller.post(listQuery({ scope, filter: filter(v) }));
        expect(res.status, `${field} ${operator} ${JSON.stringify(v)}: ${res.status === 200 ? '' : await res.clone().text()}`).toBe(200);
        return (await res.json() as { data: Array<{ id: string }> }).data.map((row) => names.get(row.id) ?? 'other').sort();
      };
      expect(await listed(value), `${field} ${operator} value`).toEqual(expected);
      expect(await listed([value]), `${field} ${operator} [value]`).toEqual(expected);

      const res = await caller.post({
        query: listQuery({ scope, filter: filter([value]) }),
        counts: [{ key: 'scalar', filter: filter(value) }, { key: 'one', filter: filter([value]) }],
      }, '/query/counts');
      expect(res.status, `${field} ${operator} counts`).toBe(200);
      const { counts } = await res.json() as { counts: Record<string, number> };
      expect(counts, `${field} ${operator} counts`).toEqual({ scalar: expected.length, one: expected.length });
    }

    // Lists of other lengths: what the compiler reads a list for answers as it did
    // before (a text match reads it as one string, workloadRuntimes as all of its
    // runtimes, a yes/no field as yes); every other operator refuses it.
    const answer = async (field: string, operator: string, value: unknown) => {
      const res = await caller.post(listQuery({ scope, filter: where({ field, operator, value }) }));
      if (res.status !== 200) return res.status;
      return (await res.json() as { data: Array<{ id: string }> }).data.map((row) => names.get(row.id) ?? 'other').sort();
    };
    expect(await answer('hostname', 'contains', [])).toEqual(['alpha', 'beta', 'gamma']);
    expect(await answer('hostname', 'notContains', ['op-alpha', 'op-beta'])).toEqual(['alpha', 'beta', 'gamma']);
    expect(await answer('workloadRuntimes', 'contains', ['docker', 'podman'])).toEqual(['beta']);
    expect(await answer('workloadRuntimes', 'contains', [])).toEqual(['alpha', 'beta', 'gamma']);
    expect(await answer('system.rebootRequired', 'equals', ['yes', 'no'])).toEqual(['alpha']);
    expect(await answer('software.notInstalled', 'equals', ['Example Browser', 'Other'])).toEqual(['alpha', 'beta', 'gamma']);
    expect(await answer('hostname', 'equals', ['op-alpha', 'op-beta'])).toBe(400);
    expect(await answer('status', 'equals', [])).toBe(400);
    expect(await answer('uptimeSeconds', 'greaterThan', [100, 200])).toBe(400);
    expect(await answer('lastSeenAt', 'before', [])).toBe(400);
  });
});

