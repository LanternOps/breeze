/**
 * The `oemUpdate` projection of `POST /devices/query` (feature #13852 W6b,
 * #13868) against real Postgres as `breeze_app`, through the real auth
 * middleware and request RLS context: each display state and its fields, every
 * sort key both ways, every filter field against the projection's own values,
 * and the same devices and values the Vendor updates tab reads today from
 * `GET /oem-updates/fleet`, for partner, organization, site-restricted,
 * empty-allowlist, other-partner and no-permission callers.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOemUpdateProjection.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OEM_DISPLAY_STATES, type DeviceListOemUpdateProjection, type OemDisplayState } from '@breeze/shared';
import { deviceOemPolicySide, deviceOemUpdateStatus, devices, organizationUsers } from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { oemUpdatesFleetRoutes } from '../../routes/oemUpdates/fleet';
import { createAccessToken } from '../../services/jwt';
import { oemGatesFingerprint } from '../../services/oemUpdates/policySideStore';
import { OEM_RELEASE_GAVE_UP } from '../../services/oemUpdates/releaseReasons';
import {
  assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';
import { insertDevices, insertManualAssets, listQuery, seedTwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono().route('/devices', deviceRoutes).route('/oem-updates', oemUpdatesFleetRoutes);

type Value = DeviceListOemUpdateProjection;
interface Row { id: string; hostname: string; orgId: string; siteId: string | null; projections?: { oemUpdate?: Value } }
interface FleetDevice {
  deviceId: string; hostname: string; orgId: string; siteId: string | null; lane: string | null; displayState: OemDisplayState;
  lastOutcome: string | null; lastAttemptAt: string | null; lastSuccessAt: string | null; rebootPendingSince: string | null;
  scheduleNotHandedBack: boolean;
}
interface Fleet { counts: Record<OemDisplayState, number>; total: number; pendingRefresh?: number; devices: FleetDevice[] }

interface Client {
  /** `POST /devices/query`; the response status and, on a 200, its rows and total. */
  query(body: Record<string, unknown>): Promise<{ status: number; rows: Row[]; total: number | null }>;
  list(body: Record<string, unknown>): Promise<Row[]>;
  /** `GET /oem-updates/fleet`: what the Vendor updates tab reads today. */
  fleet(params?: Record<string, string>): Promise<{ status: number; body: Fleet | null }>;
  /** `POST /devices/query/targets`: a "select all matching" resolution. */
  targets(body: Record<string, unknown>): Promise<{ status: number; body: { eligibleIds: string[]; deviceReportedFields: string[] } | null }>;
}

function client(token: string): Client {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const query: Client['query'] = async (body) => {
    const res = await app.request('/devices/query', { method: 'POST', headers, body: JSON.stringify(listQuery(body)) });
    if (res.status !== 200) return { status: res.status, rows: [], total: null };
    const json = await res.json() as { data: Row[]; pagination: { total: number | null } };
    return { status: 200, rows: json.data, total: json.pagination.total };
  };
  return {
    query,
    async list(body) {
      const { status, rows } = await query(body);
      if (status !== 200) throw new Error(`expected 200, got ${status}`);
      return rows;
    },
    async targets(body) {
      const res = await app.request('/devices/query/targets', { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, body: res.status === 200 ? await res.json() as { eligibleIds: string[]; deviceReportedFields: string[] } : null };
    },
    async fleet(params = {}) {
      const res = await app.request(`/oem-updates/fleet?${new URLSearchParams({ limit: '200', ...params })}`, { headers });
      return { status: res.status, body: res.status === 200 ? await res.json() as Fleet : null };
    },
  };
}

async function token(opts: { userId: string; email: string; roleId: string; scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }) {
  return createAccessToken({
    sub: opts.userId, email: opts.email, roleId: opts.roleId, orgId: opts.orgId, partnerId: opts.partnerId,
    scope: opts.scope, mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

type Grant = Array<{ resource: string; action: string }>;
const EVERYTHING: Grant = [{ resource: '*', action: '*' }];

async function partnerClient(partnerId: string, grant: Grant = EVERYTHING): Promise<Client> {
  const user = await createUser({ partnerId, email: `oem-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  if (grant.length > 0) await grantRolePermissions(role.id, grant);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null }));
}

/** An organization user; `siteIds` restricts it to those sites (an empty list: to none). */
async function orgClient(partnerId: string, orgId: string, siteIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, orgId, email: `oem-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, EVERYTHING);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId }));
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** One clock for the fixture, so the rows written and the values expected agree. */
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms);
/** Whole milliseconds, as both answers serialize them. */
const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);

type StatusRow = Partial<typeof deviceOemUpdateStatus.$inferInsert>;
type SideRow = Partial<typeof deviceOemPolicySide.$inferInsert>;

/**
 * One device per kind: what it stores, and what it shows with the vendor
 * updates flag on. A `side` without `trusted: false` is computed under this
 * process's gates.
 */
interface Kind { status?: StatusRow; side?: SideRow & { trusted?: boolean }; flagOn: Omit<Value, 'lastAttemptAt' | 'lastSuccessAt' | 'rebootPendingSince'> }

function kinds(): Record<string, Kind> {
  const managed: SideRow = { linkEnabled: true, rebootMode: 'overnight', occurrenceKey: 'occ-1', managedSince: ago(90 * DAY) };
  return {
    upToDate: {
      status: { applicability: 'applicable', lane: 'dell', occurrenceKey: 'occ-1', lastOutcome: 'success', attempts: 1, lastAttemptAt: ago(2 * DAY), lastSuccessAt: ago(2 * DAY) },
      side: { ...managed, offeredLane: 'dell' },
      flagOn: { state: 'up_to_date', lane: 'dell', lastOutcome: 'success', scheduleNotHandedBack: false, pendingRefresh: false },
    },
    failing: {
      status: { applicability: 'applicable', lane: 'hp', occurrenceKey: 'occ-1', lastOutcome: 'failed', attempts: 1, lastAttemptAt: ago(20 * DAY) },
      side: { ...managed, offeredLane: 'hp' },
      flagOn: { state: 'failing', lane: 'hp', lastOutcome: 'failed', scheduleNotHandedBack: false, pendingRefresh: false },
    },
    overdue: {
      side: { ...managed, offeredLane: 'lenovo', lastNightStart: ago(3 * DAY), pastLastNightAt: ago(3 * DAY - 2 * HOUR) },
      flagOn: { state: 'overdue', lane: 'lenovo', lastOutcome: null, scheduleNotHandedBack: false, pendingRefresh: false },
    },
    notSupported: {
      status: { applicability: 'not_supported', lane: 'surface', lastOutcome: 'not_supported', lastAttemptAt: ago(40 * DAY) },
      side: { ...managed, offeredLane: null },
      flagOn: { state: 'not_supported', lane: 'surface', lastOutcome: 'not_supported', scheduleNotHandedBack: false, pendingRefresh: false },
    },
    waiting: {
      status: { applicability: 'applicable', lane: 'dell', lastOutcome: 'success_reboot_required', lastAttemptAt: ago(3 * HOUR), lastSuccessAt: ago(2 * HOUR), rebootPendingSince: ago(HOUR) },
      side: { ...managed, offeredLane: 'dell' },
      flagOn: { state: 'waiting_for_reboot', lane: 'dell', lastOutcome: 'success_reboot_required', scheduleNotHandedBack: false, pendingRefresh: false },
    },
    rebootOverdue: {
      status: { applicability: 'applicable', lane: 'dell', lastOutcome: 'success_reboot_required', lastAttemptAt: ago(6 * DAY), lastSuccessAt: ago(6 * DAY), rebootPendingSince: ago(5 * DAY) },
      side: { ...managed, offeredLane: 'dell' },
      flagOn: { state: 'reboot_overdue', lane: 'dell', lastOutcome: 'success_reboot_required', scheduleNotHandedBack: false, pendingRefresh: false },
    },
    notManaged: {
      side: { linkEnabled: false },
      flagOn: { state: 'not_managed', lane: null, lastOutcome: null, scheduleNotHandedBack: false, pendingRefresh: false },
    },
    gaveUp: {
      status: { applicability: 'applicable', lane: 'hp', lastOutcome: 'success', lastAttemptAt: ago(9 * DAY), lastSuccessAt: ago(9 * DAY), reason: OEM_RELEASE_GAVE_UP },
      side: { linkEnabled: false, offeredLane: 'hp' },
      flagOn: { state: 'not_managed', lane: 'hp', lastOutcome: 'success', scheduleNotHandedBack: true, pendingRefresh: false },
    },
    // Past its occurrence's rollover: read as if it had no row.
    rolledOver: {
      status: { applicability: 'applicable', lane: 'hp', occurrenceKey: 'occ-1', lastOutcome: 'success', lastAttemptAt: ago(4 * DAY), lastSuccessAt: ago(4 * DAY) },
      side: { ...managed, offeredLane: 'hp', refreshAfter: ago(HOUR) },
      flagOn: { state: 'not_managed', lane: 'hp', lastOutcome: 'success', scheduleNotHandedBack: false, pendingRefresh: true },
    },
    // Computed under other gates: read as if it had no row.
    pending: {
      status: { applicability: 'applicable', lane: 'lenovo', lastOutcome: 'failed', lastAttemptAt: ago(DAY) },
      side: { ...managed, offeredLane: 'dell', trusted: false },
      flagOn: { state: 'not_managed', lane: 'lenovo', lastOutcome: 'failed', scheduleNotHandedBack: false, pendingRefresh: true },
    },
  };
}

function flagOn() {
  vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Devices of every kind in `orgId`/`siteId`, with their rows; returns kind → device id. */
async function seedKinds(orgId: string, siteId: string, only?: string[]): Promise<Record<string, string>> {
  const all = kinds();
  const names = only ?? Object.keys(all);
  const ids = await insertDevices(names.map(() => ({ orgId, siteId, osType: 'windows' as const })));
  const fingerprint = oemGatesFingerprint();
  const byKind: Record<string, string> = {};
  for (const [index, name] of names.entries()) {
    const deviceId = ids[index]!;
    byKind[name] = deviceId;
    const kind = all[name]!;
    if (kind.status) {
      await getTestDb().insert(deviceOemUpdateStatus).values({ applicability: 'applicable', ...kind.status, deviceId, orgId });
    }
    if (kind.side) {
      const { trusted = true, ...side } = kind.side;
      await getTestDb().insert(deviceOemPolicySide).values({ ...side, deviceId, orgId, gatesFingerprint: trusted ? fingerprint : 'other-gates' });
    }
  }
  return byKind;
}

const include = [{ name: 'oemUpdate' }];
const valuesById = (rows: Row[]) => new Map(rows.map((row) => [row.id, row.projections?.oemUpdate]));
const filter = (field: string, operator: string, value?: unknown) =>
  ({ operator: 'AND', conditions: [{ field, operator, value }] });

describe('POST /devices/query: oemUpdate projection', () => {
  runDb('shows each display state with the fleet row\'s fields, read at the request\'s time', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1);
    const [bare] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const values = valuesById(await (await partnerClient(f.p1.id)).list({ include }));

    for (const [name, kind] of Object.entries(kinds())) {
      const value = values.get(ids[name]!);
      expect({ name, ...value }).toEqual({
        name,
        ...kind.flagOn,
        lastAttemptAt: iso(kind.status?.lastAttemptAt),
        lastSuccessAt: iso(kind.status?.lastSuccessAt),
        rebootPendingSince: iso(kind.status?.rebootPendingSince),
      });
    }
    // Neither row: not managed, and pending while the flag is on.
    expect(values.get(bare!)).toEqual({ ...OEM_EMPTY, pendingRefresh: true });
    // Every state is covered by the fixture.
    expect(new Set([...values.values()].map((value) => value!.state))).toEqual(new Set(OEM_DISPLAY_STATES));
  });

  runDb('with the flag off the policy side is left out: nothing is managed or pending', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1);
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'false');
    const values = valuesById(await (await partnerClient(f.p1.id)).list({ include }));
    const state = (name: string) => values.get(ids[name]!)!.state;
    expect(state('upToDate')).toBe('not_managed');
    expect(state('overdue')).toBe('not_managed');
    expect(state('notSupported')).toBe('not_supported');
    expect(state('waiting')).toBe('waiting_for_reboot');
    expect(state('rebootOverdue')).toBe('reboot_overdue');
    // The lane of a past run still shows; the offered lane does not.
    expect(values.get(ids.overdue!)!.lane).toBeNull();
    expect(values.get(ids.failing!)!.lane).toBe('hp');
    expect([...values.values()].some((value) => value!.pendingRefresh)).toBe(false);
  });

  runDb('a device without a trusted policy side reads as pending, and the list writes nothing', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1, ['pending']);
    const sides = async () => getTestDb().select({ fp: deviceOemPolicySide.gatesFingerprint }).from(deviceOemPolicySide)
      .where(eq(deviceOemPolicySide.deviceId, ids.pending!));
    const before = await sides();
    const [value] = [...valuesById(await (await partnerClient(f.p1.id)).list({ include })).values()];
    expect(value).toMatchObject({ pendingRefresh: true, lane: 'lenovo' });
    expect(await sides()).toEqual(before);
  });

  runDb('every sort key orders by its value both ways, blanks last, ties by id in the same direction', async () => {
    flagOn();
    const f = await seedTwoPartners();
    await seedKinds(f.p1.orgA, f.p1.siteA1);
    await seedKinds(f.p1.orgB, f.p1.siteB1);
    await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const partner = await partnerClient(f.p1.id);
    const values = valuesById(await partner.list({ include }));
    const rank = (state: OemDisplayState) => OEM_DISPLAY_STATES.indexOf(state);
    const keyOf: Record<string, (value: Value) => string | number | null> = {
      'oemUpdate.state': (value) => rank(value.state),
      'oemUpdate.lane': (value) => value.lane,
      'oemUpdate.lastAttemptAt': (value) => value.lastAttemptAt,
      'oemUpdate.lastSuccessAt': (value) => value.lastSuccessAt,
    };
    for (const [key, of] of Object.entries(keyOf)) {
      for (const dir of ['asc', 'desc'] as const) {
        const sign = dir === 'asc' ? 1 : -1;
        const expected = [...values.entries()].sort(([idA, a], [idB, b]) => {
          const [x, y] = [of(a!), of(b!)];
          if (x !== y) {
            if (x === null) return 1;
            if (y === null) return -1;
            return (x < y ? -1 : 1) * sign;
          }
          return (idA < idB ? -1 : 1) * sign;
        }).map(([id]) => id);
        // Pages of 10, so the order holds across the cuts.
        const pages: Row[] = [];
        for (let page = 1; page <= Math.ceil(expected.length / 10); page++) {
          pages.push(...await partner.list({ include, sort: { key, dir }, pageSize: 10, page }));
        }
        expect({ key, dir, ids: pages.map((row) => row.id) }).toEqual({ key, dir, ids: expected });
      }
    }
  });

  runDb('every filter field matches the devices whose value satisfies it, in the page and the count', async () => {
    flagOn();
    const f = await seedTwoPartners();
    await seedKinds(f.p1.orgA, f.p1.siteA1);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const partner = await partnerClient(f.p1.id);
    const values = valuesById(await partner.list({ include }));
    const now = Date.now();
    const time = (at: string | null) => (at === null ? null : Date.parse(at));
    const cases: Array<[string, string, unknown, (value: Value) => boolean]> = [
      ['oemUpdate.state', 'equals', 'failing', (v) => v.state === 'failing'],
      ['oemUpdate.state', 'notEquals', 'not_managed', (v) => v.state !== 'not_managed'],
      ['oemUpdate.state', 'in', ['overdue', 'reboot_overdue'], (v) => v.state === 'overdue' || v.state === 'reboot_overdue'],
      ['oemUpdate.state', 'notIn', ['up_to_date', 'not_managed'], (v) => v.state !== 'up_to_date' && v.state !== 'not_managed'],
      ['oemUpdate.lane', 'equals', 'dell', (v) => v.lane === 'dell'],
      ['oemUpdate.lane', 'notEquals', 'dell', (v) => v.lane !== null && v.lane !== 'dell'],
      ['oemUpdate.lane', 'in', ['hp', 'surface'], (v) => v.lane === 'hp' || v.lane === 'surface'],
      ['oemUpdate.lane', 'notIn', ['hp'], (v) => v.lane !== null && v.lane !== 'hp'],
      ['oemUpdate.lane', 'isNull', undefined, (v) => v.lane === null],
      ['oemUpdate.lane', 'isNotNull', undefined, (v) => v.lane !== null],
      ...(['lastAttemptAt', 'lastSuccessAt'] as const).flatMap((name): Array<[string, string, unknown, (value: Value) => boolean]> => [
        [`oemUpdate.${name}`, 'withinLast', { amount: 7, unit: 'days' }, (v) => (time(v[name]) ?? -Infinity) >= now - 7 * DAY],
        [`oemUpdate.${name}`, 'notWithinLast', { amount: 7, unit: 'days' }, (v) => time(v[name]) !== null && time(v[name])! < now - 7 * DAY],
        [`oemUpdate.${name}`, 'before', new Date(now - 5 * DAY).toISOString(), (v) => time(v[name]) !== null && time(v[name])! < now - 5 * DAY],
        [`oemUpdate.${name}`, 'after', new Date(now - 5 * DAY).toISOString(), (v) => time(v[name]) !== null && time(v[name])! > now - 5 * DAY],
        [`oemUpdate.${name}`, 'isNull', undefined, (v) => v[name] === null],
        [`oemUpdate.${name}`, 'isNotNull', undefined, (v) => v[name] !== null],
      ]),
    ];
    for (const [field, operator, value, matches] of cases) {
      const expected = [...values.entries()].filter(([, v]) => matches(v!)).map(([id]) => id).sort();
      const { rows, total } = await partner.query({ include, filter: filter(field, operator, value), includeTotal: true });
      const name = `${field} ${operator} ${JSON.stringify(value)}`;
      expect({ name, ids: rows.map((row) => row.id).sort(), total }).toEqual({ name, ids: expected, total: expected.length });
    }
  });

  runDb('its sort keys and filter fields need the projection, and asset rows carry the empty value', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1, ['failing']);
    const [manual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerClient(f.p1.id);
    expect((await partner.query({ sort: { key: 'oemUpdate.state', dir: 'desc' } })).status).toBe(400);
    expect((await partner.query({ filter: filter('oemUpdate.state', 'equals', 'failing') })).status).toBe(400);
    expect((await partner.query({ include, filter: filter('oemUpdate.state', 'equals', 'broken') })).status).toBe(400);

    const rows = await partner.list({ class: 'all', include, sort: { key: 'oemUpdate.lane', dir: 'asc' } });
    expect(rows.map((row) => row.id)).toEqual([ids.failing, manual]);
    expect(rows[1]!.projections?.oemUpdate).toEqual(OEM_EMPTY);
  });

  runDb('lists the same devices with the same values and counts as GET /oem-updates/fleet, for each kind of caller', async () => {
    flagOn();
    const f = await seedTwoPartners();
    await seedKinds(f.p1.orgA, f.p1.siteA1);
    const siteA2 = await seedKinds(f.p1.orgA, f.p1.siteA2, ['failing', 'overdue', 'gaveUp']);
    // Server clocks write microseconds; both answers carry milliseconds.
    await getTestDb().execute(sql`UPDATE device_oem_update_status
      SET last_attempt_at = '2026-11-02T03:04:05.678999Z', last_success_at = '2026-11-02T03:04:05.000500Z'
      WHERE device_id = ${siteA2.gaveUp!}::uuid`);
    await seedKinds(f.p1.orgB, f.p1.siteB1, ['upToDate', 'waiting']);
    await seedKinds(f.p2.orgC, f.p2.siteC1, ['failing', 'notSupported']);
    // In neither answer: Quick Support, parked and decommissioned devices.
    const [ephemeral, decommissioned] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    // A device enters the holding organization only through enrollment admission.
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'parked',
        status: 'online', osType: 'windows', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    const excluded = [ephemeral!, parked, decommissioned!];
    for (const deviceId of excluded) {
      const orgId = deviceId === parked ? f.p1.holding : f.p1.orgA;
      await getTestDb().insert(deviceOemUpdateStatus).values({ deviceId, orgId, applicability: 'applicable', lastOutcome: 'failed' });
    }

    const callers: Array<[string, () => Promise<Client>, number]> = [
      ['partner', () => partnerClient(f.p1.id), 15],
      ['organization', () => orgClient(f.p1.id, f.p1.orgA), 13],
      ['site-restricted', () => orgClient(f.p1.id, f.p1.orgA, [f.p1.siteA2]), 3],
      ['empty site allowlist', () => orgClient(f.p1.id, f.p1.orgA, []), 0],
      ['other partner', () => partnerClient(f.p2.id), 2],
    ];
    for (const flag of ['true', 'false']) {
      vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', flag);
      for (const [name, make, expected] of callers) {
        const caller = await make();
        const label = `${name}, flag ${flag}`;
        // The endpoint first: it computes any pending policy side before answering, the list never does.
        const fleet = await caller.fleet();
        expect(fleet.status, label).toBe(200);
        const today = fleet.body!.devices.map((d) => ({
          id: d.deviceId, hostname: d.hostname, orgId: d.orgId, siteId: d.siteId, state: d.displayState, lane: d.lane,
          lastOutcome: d.lastOutcome, lastAttemptAt: iso(d.lastAttemptAt ? new Date(d.lastAttemptAt) : null),
          lastSuccessAt: iso(d.lastSuccessAt ? new Date(d.lastSuccessAt) : null),
          rebootPendingSince: iso(d.rebootPendingSince ? new Date(d.rebootPendingSince) : null),
          scheduleNotHandedBack: d.scheduleNotHandedBack,
        })).sort((a, b) => a.id.localeCompare(b.id));
        const rows = await caller.list({ include });
        // The endpoint computed every pending policy side, so none is pending for either.
        expect(fleet.body!.pendingRefresh, label).toBeUndefined();
        expect(rows.filter((row) => row.projections!.oemUpdate!.pendingRefresh), label).toEqual([]);
        const listed = rows.map((row) => {
          const { pendingRefresh: _pending, ...value } = row.projections!.oemUpdate!;
          return { id: row.id, hostname: row.hostname, orgId: row.orgId, siteId: row.siteId, ...value };
        }).sort((a, b) => a.id.localeCompare(b.id));
        expect(listed, label).toHaveLength(expected);
        expect(listed, label).toEqual(today);
        for (const id of excluded) expect(listed.some((row) => row.id === id), label).toBe(false);

        // The tab's state tiles and lane select: the same counts through the list's filters.
        for (const state of OEM_DISPLAY_STATES) {
          const { total } = await caller.query({ include, filter: filter('oemUpdate.state', 'equals', state), includeTotal: true });
          expect({ label, state, total }).toEqual({ label, state, total: fleet.body!.counts[state] });
        }
        const dell = await caller.fleet({ lane: 'dell' });
        const { total: dellTotal } = await caller.query({ include, filter: filter('oemUpdate.lane', 'equals', 'dell'), includeTotal: true });
        expect({ label, dellTotal }).toEqual({ label, dellTotal: dell.body!.total });
      }
    }

    // The one population difference: the list shows decommissioned devices on request; the tab never does.
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
    const partner = await partnerClient(f.p1.id);
    const withDecommissioned = await partner.list({ include, includeDecommissioned: true });
    expect(withDecommissioned.some((row) => row.id === decommissioned)).toBe(true);
    expect((await partner.fleet()).body!.devices.some((d) => d.deviceId === decommissioned)).toBe(false);
  });

  runDb('"select all matching" resolves through its filters and names the fields devices report', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1, ['failing', 'upToDate', 'pending']);
    const site = await orgClient(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const resolve = (conditions: unknown[]) => site.targets({
      query: listQuery({ include, filter: { operator: 'AND', conditions } }), excluded: [], action: 'run-script',
    });
    const failing = await resolve([{ field: 'oemUpdate.state', operator: 'equals', value: 'failing' }, { field: 'oemUpdate.lane', operator: 'isNotNull' }]);
    expect(failing.status).toBe(200);
    expect(failing.body!.eligibleIds).toEqual([ids.failing]);
    expect([...failing.body!.deviceReportedFields].sort()).toEqual(['oemUpdate.lane', 'oemUpdate.state']);
    // The time the server sent a run is not reported by the device.
    const sent = await resolve([{ field: 'oemUpdate.lastAttemptAt', operator: 'withinLast', value: { amount: 30, unit: 'days' } }]);
    expect(sent.body!.eligibleIds.sort()).toEqual([ids.failing, ids.upToDate, ids.pending].sort());
    expect(sent.body!.deviceReportedFields).toEqual([]);
  });

  runDb('a caller without devices:read gets no values from either', async () => {
    flagOn();
    const f = await seedTwoPartners();
    await seedKinds(f.p1.orgA, f.p1.siteA1, ['failing']);
    const none = await partnerClient(f.p1.id, [{ resource: 'alerts', action: 'read' }]);
    expect((await none.fleet()).status).toBe(403);
    expect((await none.query({ include })).status).toBe(403);
  });

  runDb('a status or policy side row stamped with another organization than the device\'s never reaches a value', async () => {
    flagOn();
    const f = await seedTwoPartners();
    const ids = await seedKinds(f.p1.orgA, f.p1.siteA1, ['failing', 'upToDate']);
    // The composite FK keeps the two equal; the projection pins them anyway. Organization B is
    // readable by the same caller, so only that pin keeps these rows out.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(deviceOemUpdateStatus).set({ orgId: f.p1.orgB }).where(eq(deviceOemUpdateStatus.deviceId, ids.failing!));
      await tx.update(deviceOemPolicySide).set({ orgId: f.p1.orgB }).where(eq(deviceOemPolicySide.deviceId, ids.failing!));
    });
    const partner = await partnerClient(f.p1.id);
    expect(valuesById(await partner.list({ include })).get(ids.failing!)).toEqual({ ...OEM_EMPTY, pendingRefresh: true });
    const { total } = await partner.query({ include, filter: filter('oemUpdate.state', 'equals', 'failing'), includeTotal: true });
    expect(total).toBe(0);
    for (const [field, operator, value] of [
      ['oemUpdate.lane', 'equals', 'hp'], ['oemUpdate.lastAttemptAt', 'before', ago(10 * DAY).toISOString()],
      ['oemUpdate.lastSuccessAt', 'isNull', undefined],
    ] as const) {
      const { rows } = await partner.query({ include, filter: filter(field, operator, value) });
      // The moved device reads as having no status row: blank times, no lane.
      const expected = field === 'oemUpdate.lastSuccessAt' ? [ids.failing] : [];
      expect({ field, ids: rows.map((row) => row.id) }).toEqual({ field, ids: expected });
    }
    // Read through the moved rows, its run 20 days ago would sort first ascending; without them every
    // value is blank (or not managed) and it sorts last.
    for (const key of ['oemUpdate.lastAttemptAt', 'oemUpdate.lane', 'oemUpdate.state']) {
      const sorted = await partner.list({ include, sort: { key, dir: 'asc' } });
      expect({ key, ids: sorted.map((row) => row.id) }).toEqual({ key, ids: [ids.upToDate, ids.failing] });
    }
  });
});

const OEM_EMPTY: Value = {
  state: 'not_managed', lane: null, lastOutcome: null, lastAttemptAt: null, lastSuccessAt: null,
  rebootPendingSince: null, scheduleNotHandedBack: false, pendingRefresh: false,
};
