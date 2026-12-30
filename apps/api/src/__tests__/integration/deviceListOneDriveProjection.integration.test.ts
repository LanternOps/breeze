/**
 * The `onedrive` projection of `POST /devices/query` (feature #13852 W6b)
 * against real Postgres as `breeze_app`, through the real auth middleware and
 * request RLS context: the values of one state row per device, a device with
 * no state and a device moved between organizations, sort keys, every filter
 * field against the projection's own values, the list's scope and exclusions,
 * the read permission, and agreement with `GET /onedrive/state` (the OneDrive
 * page's endpoint) for partner, organization, site-restricted and out-of-scope
 * callers.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOneDriveProjection.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import type { DeviceListOneDriveProjection } from '@breeze/shared';
import { devices, onedriveDeviceState, organizationUsers, securityStatus } from '../../db/schema';
import { onedriveRoutes } from '../../routes/onedrive';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import {
  app as listApp,
  insertDevices,
  insertNetworkAssets,
  listQuery,
  seedTwoPartners,
  type TwoPartners,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Value = DeviceListOneDriveProjection;

const EMPTY: Value = {
  reported: false, signedIn: null, filesOnDemandOn: null, oneDriveVersion: null, kfmFolders: null, kfmRedirected: null,
  kfmProtected: null, mountedCount: null, entitledCount: null, driftCount: null, lastReportedAt: null,
};

interface State {
  signedIn?: boolean;
  filesOnDemandOn?: boolean;
  oneDriveVersion?: string | null;
  kfm?: Record<string, string>;
  mounted?: string[];
  entitled?: string[];
  drift?: Array<Record<string, unknown>>;
  at?: Date;
  /** The organization stamped on the row; the device's own by default. */
  orgId?: string;
}

async function report(deviceId: string, orgId: string, state: State = {}): Promise<void> {
  await getTestDb().insert(onedriveDeviceState).values({
    deviceId,
    orgId: state.orgId ?? orgId,
    signedIn: state.signedIn ?? false,
    filesOnDemandOn: state.filesOnDemandOn ?? false,
    oneDriveVersion: state.oneDriveVersion ?? null,
    kfmFolderStates: state.kfm ?? {},
    mountedLibraries: state.mounted ?? [],
    entitledLibraries: state.entitled ?? [],
    signedInUpns: ['user@example.com'],
    driftEntries: state.drift ?? [],
    lastReportedAt: state.at ?? new Date('2026-12-10T08:00:00.000Z'),
  });
}

/** A caller of both the list and the OneDrive page's endpoint, with one token. */
interface Caller {
  list(body: Record<string, unknown>, path?: string): Promise<Response>;
  page(): Promise<Response>;
}

const pageApp = new Hono().route('/onedrive', onedriveRoutes);

function callerFor(token: string): Caller {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    list: async (body, path = '/query') => listApp.request(`/devices${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    page: async () => pageApp.request('/onedrive/state', { headers }),
  };
}

const ALL = [{ resource: '*', action: '*' }];

async function partnerCaller(partnerId: string, perms = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, email: `od-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, perms);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return callerFor(await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  }));
}

async function orgCaller(partnerId: string, orgId: string, siteIds?: string[], perms = ALL): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `od-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, perms);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  }));
}

interface PageResult { ids: string[]; total: number | null; onedrive: Record<string, Value>; status: number; body: unknown }

async function query(caller: Caller, body: Record<string, unknown>): Promise<PageResult> {
  const res = await caller.list(listQuery(body));
  const json = await res.json() as { data?: Array<{ id: string; projections?: { onedrive?: Value } }>; pagination?: { total: number | null } };
  return {
    status: res.status,
    body: json,
    ids: (json.data ?? []).map((row) => row.id),
    total: json.pagination?.total ?? null,
    onedrive: Object.fromEntries((json.data ?? []).map((row) => [row.id, row.projections?.onedrive])) as Record<string, Value>,
  };
}

async function ok(caller: Caller, body: Record<string, unknown>): Promise<PageResult> {
  const result = await query(caller, body);
  if (result.status !== 200) throw new Error(`expected 200, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result;
}

const include = [{ name: 'onedrive' }];
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const REPORTED = { field: 'onedrive.reported', operator: 'equals', value: true };

describe('POST /devices/query: onedrive projection', () => {
  runDb('the state row\'s values, a device with no state, and a network row', async () => {
    const f = await seedTwoPartners();
    const [full, bare, none] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-full' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-bare' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-none' },
    ]);
    await report(full!, f.p1.orgA, {
      signedIn: true, filesOnDemandOn: true, oneDriveVersion: '24.201.1006.0005',
      kfm: { Desktop: 'redirected', Documents: 'redirected', Pictures: 'notRedirected' },
      mounted: ['lib-1', 'lib-2'], entitled: ['lib-1', 'lib-2', 'lib-3'],
      drift: [{ libraryId: 'lib-3', displayName: 'Finance', reason: 'notMounted' }], at: new Date('2026-12-11T09:30:15.250Z'),
    });
    await report(bare!, f.p1.orgA, { at: new Date('2026-12-01T00:00:00.000Z') });
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-net' }]);
    const partner = await partnerCaller(f.p1.id);

    const result = await ok(partner, { include });
    expect(result.onedrive[full!]).toEqual({
      reported: true, signedIn: true, filesOnDemandOn: true, oneDriveVersion: '24.201.1006.0005', kfmFolders: 3, kfmRedirected: 2,
      kfmProtected: false, mountedCount: 2, entitledCount: 3, driftCount: 1, lastReportedAt: '2026-12-11T09:30:15.250Z',
    });
    // A state row with nothing in its lists: reported, nothing protected (no folder reported).
    expect(result.onedrive[bare!]).toEqual({
      reported: true, signedIn: false, filesOnDemandOn: false, oneDriveVersion: null, kfmFolders: 0, kfmRedirected: 0,
      kfmProtected: false, mountedCount: 0, entitledCount: 0, driftCount: 0, lastReportedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(result.onedrive[none!]).toEqual(EMPTY);
    // The signed-in accounts are never returned.
    expect(JSON.stringify(result.body)).not.toContain('user@example.com');

    const all = await ok(partner, { include, class: 'all' });
    const network = (all.body as { data: Array<{ class: string; projections?: { onedrive?: Value } }> }).data.find((row) => row.class === 'network');
    expect(network?.projections?.onedrive).toEqual(EMPTY);
  });

  runDb('a moved device: a state row stamped with its previous organization never counts', async () => {
    const f = await seedTwoPartners();
    const [moved, stays] = await insertDevices([
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-moved' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-stays' },
    ]);
    await report(moved!, f.p1.orgB, { orgId: f.p1.orgA, signedIn: true, drift: [{ reason: 'x' }] });
    await report(stays!, f.p1.orgB, { signedIn: true });
    const partner = await partnerCaller(f.p1.id);

    const result = await ok(partner, { include });
    expect(result.onedrive[moved!]).toEqual(EMPTY);
    for (const condition of [REPORTED, { field: 'onedrive.signedIn', operator: 'equals', value: true }]) {
      const filtered = await ok(partner, { include, filter: where(condition) });
      expect({ ids: filtered.ids, total: filtered.total }, JSON.stringify(condition)).toEqual({ ids: [stays], total: 1 });
    }
    const sorted = await ok(partner, { include, sort: { key: 'onedrive.signedIn', dir: 'desc' } });
    expect(sorted.ids).toEqual([stays, moved]);
  });

  runDb('sort keys order by the projection\'s own value, blanks last both ways, and need the projection', async () => {
    const f = await seedTwoPartners();
    const ids = await insertDevices(Array.from({ length: 7 }, (_, i) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `od-sort-${i}` })));
    const states: State[] = [
      { signedIn: true, filesOnDemandOn: false, kfm: { Desktop: 'redirected' }, mounted: ['a'], entitled: ['a', 'b'], drift: [], at: new Date('2026-12-05T00:00:00Z') },
      { signedIn: false, filesOnDemandOn: true, kfm: { Desktop: 'redirected', Documents: 'redirected' }, mounted: [], entitled: ['a'], drift: [{}, {}], at: new Date('2026-12-07T00:00:00Z') },
      { signedIn: true, filesOnDemandOn: true, kfm: {}, mounted: ['a', 'b', 'c'], entitled: [], drift: [{}], at: new Date('2026-12-06T00:00:00Z') },
      { signedIn: false, filesOnDemandOn: false, kfm: { Desktop: 'notRedirected' }, mounted: ['a'], entitled: ['a', 'b', 'c'], drift: [{}], at: new Date('2026-12-07T00:00:00Z') },
      { signedIn: true, filesOnDemandOn: true, kfm: { Desktop: 'redirected', Pictures: 'redirected', Documents: 'redirected' }, mounted: ['a', 'b'], entitled: ['a'], drift: [], at: new Date('2026-12-01T00:00:00Z') },
    ];
    for (const [i, state] of states.entries()) await report(ids[i]!, f.p1.orgA, state);
    const partner = await partnerCaller(f.p1.id);
    const values = (await ok(partner, { include })).onedrive;
    const fieldOf: Record<string, keyof Value> = {
      'onedrive.signedIn': 'signedIn', 'onedrive.filesOnDemandOn': 'filesOnDemandOn', 'onedrive.kfmRedirected': 'kfmRedirected',
      'onedrive.mountedCount': 'mountedCount', 'onedrive.entitledCount': 'entitledCount', 'onedrive.driftCount': 'driftCount',
      'onedrive.lastReportedAt': 'lastReportedAt',
    };
    for (const [key, field] of Object.entries(fieldOf)) {
      for (const dir of ['asc', 'desc'] as const) {
        const sign = dir === 'asc' ? 1 : -1;
        const rank = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v) as number | string | null;
        const expected = [...ids].sort((a, b) => {
          const va = rank(values[a]![field]);
          const vb = rank(values[b]![field]);
          if ((va === null) !== (vb === null)) return va === null ? 1 : -1;
          if (va !== vb) return sign * (va! < vb! ? -1 : 1);
          return sign * (a < b ? -1 : 1);
        });
        const sorted = await ok(partner, { include, sort: { key, dir } });
        expect(sorted.ids, `${key} ${dir}`).toEqual(expected);
      }
    }
    // Class all: network rows carry a typed blank of each key's type and sort with the blanks.
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-sort-net' }]);
    for (const [key, field] of Object.entries(fieldOf)) {
      for (const dir of ['asc', 'desc'] as const) {
        const sign = dir === 'asc' ? 1 : -1;
        const rank = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v) as number | string | null;
        const reported = ids.filter((id) => values[id]![field] !== null).sort((a, b) => {
          const va = rank(values[a]![field])!;
          const vb = rank(values[b]![field])!;
          if (va !== vb) return sign * (va < vb ? -1 : 1);
          return sign * (a < b ? -1 : 1);
        });
        const mixed = await query(partner, { include, class: 'all', sort: { key, dir } });
        expect(mixed.status, `${key} ${dir} class all`).toBe(200);
        const rowIds = (mixed.body as { data: Array<{ rowId: string }> }).data.map((row) => row.rowId);
        expect(rowIds.slice(0, reported.length), `${key} ${dir} class all`).toEqual(reported.map((id) => `agent:${id}`));
        // The blanks: the two agent devices with no state and the network row, after every value.
        expect(new Set(rowIds.slice(reported.length)), `${key} ${dir} class all blanks`)
          .toEqual(new Set([`agent:${ids[5]}`, `agent:${ids[6]}`, `network:${net}`]));
      }
    }
    const refused = await query(partner, { sort: { key: 'onedrive.driftCount', dir: 'desc' } });
    expect(refused.status).toBe(400);
  });

  runDb('every filter field matches the projection\'s value on the same device, and the count matches', async () => {
    const f = await seedTwoPartners();
    const ids = await insertDevices(Array.from({ length: 9 }, (_, i) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `od-flt-${i}` })));
    const day = 24 * 3600_000;
    const folders = ['Desktop', 'Documents', 'Pictures'];
    for (const [i, deviceId] of ids.entries()) {
      if (i === 8) continue; // no state reported
      const kfm = Object.fromEntries(folders.slice(0, i % 4).map((name, k) => [name, (i + k) % 3 === 0 ? 'notRedirected' : 'redirected']));
      await report(deviceId, f.p1.orgA, {
        signedIn: i % 2 === 0, filesOnDemandOn: i % 3 === 0, kfm,
        mounted: Array.from({ length: i % 3 }, (_, k) => `m${k}`), entitled: Array.from({ length: i % 4 }, (_, k) => `e${k}`),
        drift: Array.from({ length: (i * 5) % 3 }, () => ({ reason: 'notMounted' })), at: new Date(Date.now() - i * day),
      });
    }
    const partner = await partnerCaller(f.p1.id);
    const all = await ok(partner, { include });
    expect(all.ids.length).toBe(9);

    const ops: Array<[string, (a: number, b: number) => boolean]> = [
      ['equals', (a, b) => a === b], ['notEquals', (a, b) => a !== b], ['greaterThan', (a, b) => a > b],
      ['greaterThanOrEquals', (a, b) => a >= b], ['lessThan', (a, b) => a < b], ['lessThanOrEquals', (a, b) => a <= b],
    ];
    const cases: Array<{ condition: Record<string, unknown>; match: (v: Value) => boolean }> = [];
    for (const field of ['reported', 'signedIn', 'filesOnDemandOn', 'kfmProtected'] as const) {
      for (const value of [true, false]) {
        cases.push({ condition: { field: `onedrive.${field}`, operator: 'equals', value }, match: (v) => v[field] === value });
        // A blank (here always: no state) is neither equal nor unequal; `reported` is never blank.
        cases.push({ condition: { field: `onedrive.${field}`, operator: 'notEquals', value }, match: (v) => v[field] !== null && v[field] !== value });
      }
    }
    for (const field of ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'] as const) {
      for (const [operator, compare] of ops) {
        for (const n of [0, 1, 2]) {
          cases.push({ condition: { field: `onedrive.${field}`, operator, value: n }, match: (v) => v[field] !== null && compare(v[field]!, n) });
        }
      }
    }
    const at = (v: Value) => (v.lastReportedAt === null ? null : Date.parse(v.lastReportedAt));
    const recent = Date.now() - 4.5 * day;
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'isNull' }, match: (v) => at(v) === null });
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'isNotNull' }, match: (v) => at(v) !== null });
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'after', value: new Date(recent).toISOString() }, match: (v) => (at(v) ?? -Infinity) > recent });
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'before', value: new Date(recent).toISOString() }, match: (v) => (at(v) ?? Infinity) < recent });
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'withinLast', value: { amount: 4.5, unit: 'days' } }, match: (v) => (at(v) ?? -Infinity) >= recent });
    cases.push({ condition: { field: 'onedrive.lastReportedAt', operator: 'notWithinLast', value: { amount: 4.5, unit: 'days' } }, match: (v) => (at(v) ?? Infinity) < recent });

    for (const { condition, match } of cases) {
      const expected = all.ids.filter((id) => match(all.onedrive[id]!)).sort();
      const filtered = await ok(partner, { include, filter: where(condition) });
      expect(filtered.ids.slice().sort(), JSON.stringify(condition)).toEqual(expected);
      expect(filtered.total, `${JSON.stringify(condition)} total`).toBe(expected.length);
    }
    // Every boolean value appears on some device, so the cases above are not vacuous.
    for (const field of ['signedIn', 'filesOnDemandOn', 'kfmProtected'] as const) {
      expect(new Set(Object.values(all.onedrive).map((v) => v[field])), field).toEqual(new Set([true, false, null]));
    }

    // Without the projection each field finds the same devices (all ten: deviceListOneDriveFacts); a bad value is a 400 at its condition.
    const bare = await ok(partner, { filter: where(REPORTED) });
    expect(bare.ids.slice().sort()).toEqual(all.ids.filter((id) => all.onedrive[id]!.reported).sort());
    expect(bare.onedrive[bare.ids[0]!]).toBeUndefined();
    const bad = await query(partner, { include, filter: where({ field: 'onedrive.driftCount', operator: 'equals', value: -1 }) });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('INVALID_LIST_QUERY');
    const badArgs = await query(partner, { include: [{ name: 'onedrive', args: { orgId: f.p1.orgB } }] });
    expect(badArgs.status).toBe(400);
  });

  runDb('folder and list conditions beside other conditions, in AND and OR, and beside another projection\'s', async () => {
    const f = await seedTwoPartners();
    const [a, b, c, none, moved] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-mix-a', osType: 'windows' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-mix-b', osType: 'macos' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-mix-c', osType: 'windows' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-mix-none', osType: 'linux' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-mix-moved', osType: 'windows' },
    ]);
    await report(a!, f.p1.orgA, { signedIn: true, kfm: { Desktop: 'redirected' }, mounted: ['x'] });
    await report(b!, f.p1.orgA, { signedIn: false, kfm: { Desktop: 'not_redirected' }, mounted: ['x', 'y'] });
    await report(c!, f.p1.orgB, { signedIn: true, kfm: {}, drift: [{}] });
    await report(moved!, f.p1.orgB, { orgId: f.p1.orgA, kfm: { Desktop: 'redirected' }, mounted: ['x', 'y'], drift: [{}] });
    await getTestDb().insert(securityStatus).values({
      deviceId: c!, orgId: f.p1.orgB, provider: 'other', encryptionStatus: 'encrypted', encryptionDetails: { source: 'bitlocker' }, localAdminSummary: { accounts: [{}, {}] },
    });
    const partner = await partnerCaller(f.p1.id);
    const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value });
    const or = (...conditions: unknown[]) => ({ operator: 'OR', conditions });
    const both = [...include, { name: 'securityStatus' }];
    const cases: Array<[unknown, Array<string | undefined>]> = [
      [where(is('onedrive.kfmProtected', true), is('osType', 'windows')), [a]],
      [where(is('onedrive.kfmProtected', false), is('onedrive.mountedCount', 2), is('onedrive.signedIn', false)), [b]],
      [or(is('onedrive.kfmProtected', true), is('osType', 'linux')), [a, none]],
      [or(is('onedrive.mountedCount', 2), is('onedrive.driftCount', 1)), [b, c]],
      [where(is('osType', 'linux', 'notEquals'), or(is('onedrive.reported', false), is('onedrive.kfmFolders', 1))), [a, b, moved]],
      [where(where(is('onedrive.kfmFolders', 1), is('hostname', 'od-mix', 'startsWith')), is('onedrive.kfmRedirected', 0)), [b]],
      // A device with no security report is not reported, and matches no value of it (no account count of 0).
      [where(is('onedrive.kfmFolders', 0, 'greaterThanOrEquals'), is('securityStatus.reported', false)), [a, b]],
      [where(is('onedrive.kfmFolders', 0, 'greaterThanOrEquals'), is('securityStatus.adminAccounts', 0, 'greaterThanOrEquals')), [c]],
      [or(is('onedrive.kfmProtected', true), is('securityStatus.encryptionMethod', 'bitlocker'), is('osType', 'linux')), [a, c, none]],
    ];
    for (const [filter, expected] of cases) {
      const got = await ok(partner, { include: both, filter });
      expect({ filter, ids: [...got.ids].sort(), total: got.total }).toEqual({ filter, ids: [...expected].sort(), total: expected.length });
    }
  });

  runDb('the share of moved folders orders the devices a caller may see, by name where it is equal, on every page', async () => {
    const f = await seedTwoPartners();
    const folders = (redirected: number, total: number) =>
      Object.fromEntries(Array.from({ length: total }, (_, i) => [`F${i}`, i < redirected ? 'redirected' : 'notRedirected']));
    // Inserted in no order of name or share.
    const rows = [
      { name: 'zulu', kfm: folders(1, 3) },
      { name: 'all', kfm: folders(3, 3) },
      { name: 'Alpha', kfm: folders(2, 6) },
      { name: 'four-of-ten', kfm: folders(4, 10) },
      { name: 'twin', kfm: folders(3, 9) },
      { name: 'twin', kfm: folders(1, 3) },
      { name: 'zero', kfm: folders(0, 2) },
      { name: 'no-folders', kfm: {} },
      { name: 'unknown', kfm: folders(2, 2) },
      { name: 'no-state', kfm: null },
      // Enough of one share that the first page ends among them.
      ...Array.from({ length: 20 }, (_, i) => ({ name: `half ${20 - i}`, kfm: folders(1, 2) })),
    ];
    // The name shown decides, not the hostname.
    const ids = await insertDevices(rows.map((row, i) => ({
      orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `share-${rows.length - i}`, displayName: row.name,
    })));
    for (const [i, row] of rows.entries()) if (row.kfm) await report(ids[i]!, f.p1.orgA, { kfm: row.kfm });
    await getTestDb().execute(sql`UPDATE onedrive_device_state SET kfm_folder_states = 'null'::jsonb WHERE device_id = ${ids[8]!}::uuid`);
    // Each would stand in the middle if the caller could see it or the search took it.
    const [otherSite, otherOrg, otherName] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'share-site' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'share-org' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'another' },
    ]);
    await report(otherSite!, f.p1.orgA, { kfm: folders(1, 2) });
    await report(otherOrg!, f.p1.orgB, { kfm: folders(1, 2) });
    await report(otherName!, f.p1.orgA, { kfm: folders(1, 2) });

    const [zulu, all, alpha, fourOfTen, twinA, twinB, zero] = ids as [string, string, string, string, string, string, string];
    const blanks = ids.slice(7, 10);
    const halves = ids.slice(10).reverse();
    const twins = [twinA, twinB].sort();
    const ascending = [zero, alpha, ...twins, zulu, fourOfTen, ...halves, all];
    const caller = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const key = 'onedrive.kfmShare';
    for (const [dir, expected] of [['asc', ascending], ['desc', [...ascending].reverse()]] as const) {
      const walked: string[] = [];
      for (let page = 1; page <= 2; page += 1) {
        const result = await ok(caller, { include, search: 'share-', sort: { key, dir }, page, pageSize: 25, includeTotal: true });
        expect(result.total, dir).toBe(rows.length);
        expect(result.ids, dir).toHaveLength(page === 1 ? 25 : rows.length - 25);
        walked.push(...result.ids);
      }
      expect(walked.slice(0, expected.length), dir).toEqual(expected);
      expect(new Set(walked.slice(expected.length)), `${dir} blanks`).toEqual(new Set(blanks));
      expect(walked).toHaveLength(rows.length);
    }

    // Beside other classes the devices keep the order, and what has no share stays last.
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'share-net' }]);
    for (const [dir, expected] of [['asc', ascending], ['desc', [...ascending].reverse()]] as const) {
      const mixed = await query(caller, { include, class: 'all', search: 'share-', sort: { key, dir } });
      expect(mixed.status, dir).toBe(200);
      const rowIds = (mixed.body as { data: Array<{ rowId: string }> }).data.map((row) => row.rowId);
      expect(rowIds.slice(0, expected.length), dir).toEqual(expected.map((id) => `agent:${id}`));
      expect(new Set(rowIds.slice(expected.length)), dir).toEqual(new Set([...blanks.map((id) => `agent:${id}`), `network:${net}`]));
    }

    // The key of before still orders by the number of folders.
    const old = await ok(caller, { include, search: 'share-', sort: { key: 'onedrive.kfmRedirected', dir: 'desc' } });
    expect(old.ids[0]).toBe(fourOfTen);
  });

  runDb('scope applies: sites, an empty allowlist, another partner, and the list\'s exclusions', async () => {
    const f = await seedTwoPartners();
    const [a1, a2, b1, foreign, ephemeral, decommissioned] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
      { orgId: f.p2.orgC, siteId: f.p2.siteC1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    const parked = await insertParked(f);
    for (const [deviceId, orgId] of [[a1, f.p1.orgA], [a2, f.p1.orgA], [b1, f.p1.orgB], [foreign, f.p2.orgC],
      [ephemeral, f.p1.orgA], [decommissioned, f.p1.orgA], [parked, f.p1.holding]] as const) {
      await report(deviceId!, orgId, { signedIn: true });
    }
    const filter = where(REPORTED);

    const partner = await ok(await partnerCaller(f.p1.id), { include, filter });
    expect({ ids: partner.ids.sort(), total: partner.total }).toEqual({ ids: [a1, a2, b1].sort(), total: 3 });
    const siteUser = await ok(await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), { include, filter });
    expect({ ids: siteUser.ids, total: siteUser.total }).toEqual({ ids: [a1], total: 1 });
    const noSites = await ok(await orgCaller(f.p1.id, f.p1.orgA, []), { include, filter });
    expect({ ids: noSites.ids, total: noSites.total }).toEqual({ ids: [], total: 0 });
    const other = await ok(await partnerCaller(f.p2.id), { include, filter });
    expect(other.ids).toEqual([foreign]);
    // Decommissioned devices only on request, as the list.
    const withDecommissioned = await ok(await partnerCaller(f.p1.id), { include, filter, includeDecommissioned: true });
    expect(withDecommissioned.ids.sort()).toEqual([a1, a2, b1, decommissioned].sort());
  });

  runDb('stored lists of an unexpected shape read as empty, never as an error; JSON null reads as unknown', async () => {
    const f = await seedTwoPartners();
    const [odd] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-odd' }]);
    await report(odd!, f.p1.orgA, { signedIn: true });
    await getTestDb().execute(sql`UPDATE onedrive_device_state SET kfm_folder_states = '["redirected"]'::jsonb,
      mounted_libraries = '{"a": 1}'::jsonb, entitled_libraries = '"x"'::jsonb, drift_entries = '7'::jsonb WHERE device_id = ${odd!}::uuid`);
    const partner = await partnerCaller(f.p1.id);
    const result = await ok(partner, { include });
    expect(result.onedrive[odd!]).toMatchObject({ reported: true, kfmFolders: 0, kfmRedirected: 0, kfmProtected: false, mountedCount: 0, entitledCount: 0, driftCount: 0 });
    for (const key of ['onedrive.kfmRedirected', 'onedrive.driftCount']) {
      expect((await ok(partner, { include, sort: { key, dir: 'desc' } })).ids, key).toEqual([odd]);
    }
    const none = await ok(partner, { include, filter: where({ field: 'onedrive.kfmProtected', operator: 'equals', value: false }) });
    expect(none.ids).toEqual([odd]);

    // JSON null is what the heartbeat stores for a field over its bound: unknown,
    // so every count reads blank and matches no comparison, never 0.
    await getTestDb().execute(sql`UPDATE onedrive_device_state SET kfm_folder_states = 'null'::jsonb,
      mounted_libraries = 'null'::jsonb, entitled_libraries = 'null'::jsonb, drift_entries = 'null'::jsonb WHERE device_id = ${odd!}::uuid`);
    const unknown = await ok(partner, { include });
    expect(unknown.onedrive[odd!]).toMatchObject({ reported: true, signedIn: true, kfmFolders: null, kfmRedirected: null, kfmProtected: null, mountedCount: null, entitledCount: null, driftCount: null });
    for (const [field, operator, value] of [['kfmProtected', 'equals', false], ['driftCount', 'equals', 0], ['mountedCount', 'lessThan', 1]] as const) {
      const found = await ok(partner, { include, filter: where({ field: `onedrive.${field}`, operator, value }) });
      expect(found.ids, `${field} ${operator}`).toEqual([]);
    }
    // "Is not" on folder protection and "is unknown" find a device that reported without the value.
    for (const condition of [{ operator: 'notEquals', value: true }, { operator: 'notEquals', value: false }, { operator: 'isNull' }]) {
      expect((await ok(partner, { include, filter: where({ field: 'onedrive.kfmProtected', ...condition }) })).ids, JSON.stringify(condition)).toEqual([odd]);
    }
  });

  runDb('counts are exact: a stored map or list over the heartbeat\'s bound (an older row) reads its true count', async () => {
    const f = await seedTwoPartners();
    const [atBound, overBound] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-at-bound' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-over-bound' },
    ]);
    const folders = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`F${i}`, 'redirected']));
    const list = (n: number) => Array.from({ length: n }, (_, i) => `lib-${i}`);
    await report(atBound!, f.p1.orgA, { signedIn: true, kfm: folders(64), mounted: list(1000), entitled: list(1000), drift: list(1000).map((libraryId) => ({ libraryId })) });
    await report(overBound!, f.p1.orgA, { signedIn: true, kfm: folders(65), mounted: list(25_000), entitled: list(1001), drift: list(1001).map((libraryId) => ({ libraryId })) });
    const partner = await partnerCaller(f.p1.id);
    const result = await ok(partner, { include });
    expect(result.onedrive[atBound!]).toMatchObject({ reported: true, signedIn: true, kfmFolders: 64, kfmRedirected: 64, kfmProtected: true, mountedCount: 1000, entitledCount: 1000, driftCount: 1000 });
    expect(result.onedrive[overBound!]).toMatchObject({ reported: true, signedIn: true, kfmFolders: 65, kfmRedirected: 65, kfmProtected: true, mountedCount: 25_000, entitledCount: 1001, driftCount: 1001 });
    for (const [field, over] of [['kfmFolders', 64], ['mountedCount', 20_000], ['entitledCount', 1000], ['driftCount', 1000]] as const) {
      const found = await ok(partner, { include, filter: where({ field: `onedrive.${field}`, operator: 'greaterThan', value: over }) });
      expect(found.ids, field).toEqual([overBound]);
    }
    const sorted = await ok(partner, { include, sort: { key: 'onedrive.mountedCount', dir: 'desc' } });
    expect(sorted.ids).toEqual([overBound, atBound]);
  });

  runDb('a caller without devices:read gets no projection values, as the OneDrive page\'s endpoint', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await report(device!, f.p1.orgA, { signedIn: true });
    for (const caller of [
      await partnerCaller(f.p1.id, [{ resource: 'alerts', action: 'read' }]),
      await orgCaller(f.p1.id, f.p1.orgA, undefined, [{ resource: 'alerts', action: 'read' }]),
    ]) {
      const res = await caller.list(listQuery({ include }));
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('"onedrive"');
      expect((await caller.page()).status).toBe(403);
    }
  });
});

describe('POST /devices/query onedrive agrees with GET /onedrive/state', () => {
  interface PageRow {
    deviceId: string; signedIn: boolean; filesOnDemandOn: boolean; oneDriveVersion: string | null;
    kfmFolderStates: Record<string, string> | null; mountedLibraries: string[] | null; entitledLibraries: string[] | null;
    driftEntries: unknown[] | null; lastReportedAt: string;
  }
  interface PageBody { devices: PageRow[]; stats: { total: number; signedIn: number; kfmProtected: number; withDrift: number } }

  /**
   * The page's row as the projection's value: what each column of the OneDrive page
   * shows. A map or list the page returns as null (stored as unknown) is a blank count.
   */
  function asValue(row: PageRow): Value {
    const kfm = row.kfmFolderStates === null ? null : Object.values(row.kfmFolderStates);
    const redirected = kfm?.filter((v) => v === 'redirected').length ?? null;
    return {
      reported: true, signedIn: row.signedIn, filesOnDemandOn: row.filesOnDemandOn, oneDriveVersion: row.oneDriveVersion,
      kfmFolders: kfm?.length ?? null, kfmRedirected: redirected, kfmProtected: kfm === null ? null : kfm.length > 0 && redirected === kfm.length,
      mountedCount: row.mountedLibraries?.length ?? null, entitledCount: row.entitledLibraries?.length ?? null, driftCount: row.driftEntries?.length ?? null,
      lastReportedAt: new Date(row.lastReportedAt).toISOString(),
    };
  }

  async function seedFleet(f: TwoPartners) {
    const [a1, a2, b1, foreign, ephemeral, decommissioned, moved, unreported] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-par-a1' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'od-par-a2' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-par-b1' },
      { orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'od-par-foreign' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-par-qs', isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-par-decom', status: 'decommissioned' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'od-par-moved' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'od-par-none' },
    ]);
    const parked = await insertParked(f);
    const states: Array<[string, string, State]> = [
      [a1!, f.p1.orgA, { signedIn: true, filesOnDemandOn: true, oneDriveVersion: '24.1', kfm: { Desktop: 'redirected', Documents: 'redirected' }, mounted: ['x'], entitled: ['x', 'y'], drift: [{ libraryId: 'y', displayName: 'Y', reason: 'notMounted' }], at: new Date('2026-12-12T10:11:12.345Z') }],
      [a2!, f.p1.orgA, { signedIn: false, kfm: { Desktop: 'notRedirected' }, at: new Date('2026-12-02T00:00:00.000Z') }],
      [b1!, f.p1.orgB, { signedIn: true, kfm: { Desktop: 'redirected' }, mounted: ['a', 'b'], entitled: ['a'] }],
      [foreign!, f.p2.orgC, { signedIn: true }],
      [ephemeral!, f.p1.orgA, { signedIn: true }],
      [decommissioned!, f.p1.orgA, { signedIn: true, drift: [{ reason: 'x' }] }],
      [moved!, f.p1.orgB, { orgId: f.p1.orgA, signedIn: true }],
      [parked, f.p1.holding, { signedIn: true }],
    ];
    for (const [deviceId, orgId, state] of states) await report(deviceId, orgId, state);
    // a2's folder map and lists were over the heartbeat's bounds: stored as unknown.
    await getTestDb().execute(sql`UPDATE onedrive_device_state SET kfm_folder_states = 'null'::jsonb,
      mounted_libraries = 'null'::jsonb, entitled_libraries = 'null'::jsonb, drift_entries = 'null'::jsonb WHERE device_id = ${a2!}::uuid`);
    return { a1: a1!, a2: a2!, b1: b1!, foreign: foreign!, ephemeral: ephemeral!, decommissioned: decommissioned!, moved: moved!, unreported: unreported!, parked };
  }

  /** The list's preset ("has a reported state") and the page's tiles as list counts. */
  async function listView(caller: Caller) {
    const rows = await ok(caller, { include, filter: where(REPORTED) });
    const count = async (condition: Record<string, unknown>) =>
      (await ok(caller, { include, filter: where(REPORTED, condition), includeTotal: true })).total;
    return {
      rows,
      stats: {
        total: rows.total,
        signedIn: await count({ field: 'onedrive.signedIn', operator: 'equals', value: true }),
        kfmProtected: await count({ field: 'onedrive.kfmProtected', operator: 'equals', value: true }),
        withDrift: await count({ field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }),
      },
    };
  }

  runDb('the same devices and values for partner, organization, site-restricted and out-of-scope callers, less the list\'s exclusions', async () => {
    const f = await seedTwoPartners();
    const d = await seedFleet(f);
    // Rows today's page shows that the list never does: Quick Support, decommissioned
    // (the list shows them on request), parked, and a moved device whose state row
    // still carries its previous organization.
    const listNever = new Set([d.ephemeral, d.decommissioned, d.parked, d.moved]);

    const callers: Array<[string, Caller, string[]]> = [
      ['partner', await partnerCaller(f.p1.id), [d.a1, d.a2, d.b1]],
      ['organization', await orgCaller(f.p1.id, f.p1.orgA), [d.a1, d.a2]],
      ['site-restricted', await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), [d.a1]],
      ['empty site allowlist', await orgCaller(f.p1.id, f.p1.orgA, []), []],
      ['out of scope (another partner)', await partnerCaller(f.p2.id), [d.foreign]],
    ];
    for (const [name, caller, expected] of callers) {
      const res = await caller.page();
      expect(res.status, name).toBe(200);
      const page = await res.json() as PageBody;
      const pageRows = page.devices.filter((row) => !listNever.has(row.deviceId));
      const { rows, stats } = await listView(caller);

      expect(rows.ids.slice().sort(), name).toEqual([...expected].sort());
      expect(pageRows.map((row) => row.deviceId).sort(), name).toEqual([...expected].sort());
      for (const row of pageRows) expect(rows.onedrive[row.deviceId], `${name} ${row.deviceId}`).toEqual(asValue(row));
      // The tiles, over the same population.
      const pageStats = {
        total: pageRows.length,
        signedIn: pageRows.filter((row) => row.signedIn).length,
        kfmProtected: pageRows.filter((row) => asValue(row).kfmProtected).length,
        withDrift: pageRows.filter((row) => (row.driftEntries?.length ?? 0) > 0).length,
      };
      expect(stats, name).toEqual(pageStats);
      // Nothing outside the caller's scope on either side.
      for (const id of [d.foreign, d.a2, d.b1]) {
        if (!expected.includes(id)) {
          expect(rows.ids, `${name} ${id}`).not.toContain(id);
          expect(page.devices.map((row) => row.deviceId), `${name} ${id}`).not.toContain(id);
        }
      }
      expect(rows.ids, name).not.toContain(d.unreported);
    }

    // The population difference, stated: the partner's page lists the Quick Support,
    // decommissioned and moved devices; the list does not.
    const partnerPage = await (await (await partnerCaller(f.p1.id)).page()).json() as PageBody;
    const shown = new Set(partnerPage.devices.map((row) => row.deviceId));
    for (const id of [d.ephemeral, d.decommissioned, d.moved]) expect(shown.has(id), id).toBe(true);
  });
});

/** A parked device: in the partner's holding organization, admitted as enrollment does. */
async function insertParked(f: TwoPartners): Promise<string> {
  const parked = randomUUID();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'od-parked',
      status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
  });
  return parked;
}

/**
 * Targets and export take the same `include` (feature #13852 W3a1): an
 * onedrive filter chooses their rows under the list's scope and names its
 * device-reported fields; the projection's value is never written.
 */
describe('POST /devices/query/targets and /export: the onedrive projection', () => {
  runDb('a onedrive filter chooses the set under the caller\'s sites, its sort orders the file, and its value is never written', async () => {
    const f = await seedTwoPartners();
    const [drift2, drift1, clean, otherSite] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'odt-two' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'odt-one' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'odt-clean' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'odt-other-site' },
    ]);
    await report(drift2!, f.p1.orgA, { drift: [{}, {}] });
    await report(drift1!, f.p1.orgA, { drift: [{}] });
    await report(clean!, f.p1.orgA, {});
    await report(otherSite!, f.p1.orgA, { drift: [{}] });
    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const partner = await partnerCaller(f.p1.id);
    const drifting = listQuery({ class: 'all', include, filter: where(REPORTED, { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }) });

    const targets = await siteUser.list({ query: drifting, excluded: [], action: 'run-script' }, '/query/targets');
    expect(targets.status).toBe(200);
    const resolution = await targets.json() as { eligibleIds: string[]; eligibleCount: number; deviceReportedFields: string[] };
    expect(resolution.eligibleIds.sort()).toEqual([drift2, drift1].sort());
    expect(resolution.eligibleCount).toBe(2);
    expect(resolution.deviceReportedFields.sort()).toEqual(['onedrive.driftCount', 'onedrive.reported']);
    expect(JSON.stringify(resolution)).not.toContain('"driftCount":');
    const byTime = await siteUser.list({
      query: listQuery({ include, filter: where({ field: 'onedrive.lastReportedAt', operator: 'isNotNull' }) }), excluded: [], action: 'run-script',
    }, '/query/targets');
    expect((await byTime.json() as { deviceReportedFields: string[] }).deviceReportedFields).toEqual(['onedrive.lastReportedAt']);

    const file = await siteUser.list({
      query: listQuery({ include, filter: where(REPORTED), sort: { key: 'onedrive.driftCount', dir: 'desc' } }), columns: ['hostname'],
    }, '/query/export');
    expect(file.status).toBe(200);
    const lines = (await file.text()).trim().split('\n').map((line) => line.split(',')[0]!.replace(/^"|"$/g, ''));
    expect(lines).toEqual(['Device', 'odt-two', 'odt-one', 'odt-clean']);

    const column = await partner.list({ query: listQuery({ include }), columns: ['hostname', 'onedrive.driftCount'] }, '/query/export');
    expect(column.status).toBe(400);
  });
});
