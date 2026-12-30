/**
 * Readings a device can leave out of its security report (#14388), against
 * real Postgres as `breeze_app` through `POST /devices/query` and
 * `POST /devices/query/counts`:
 *
 * - Firewall: a device that reported without a firewall reading is "Unknown".
 *   The Unknown tile and the Unknown quick filter are one condition
 *   (`firewallEnabled isNull`), which never matches a device with no report.
 *   Enabled + Disabled + Unknown + Not reported is the list's total. The CSV
 *   export (`POST /devices/query/export`) writes "Unknown" for it too, and
 *   "Not reported" for a device with no report.
 * - Password policy: a device that reported without a local-administrator
 *   summary has no Local or Admin count (null), not 0; a device whose summary
 *   says 0 has 0. A count filter never matches a null, and a sort puts it last.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListSecurityReadings.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { securityStatus } from '../../db/schema';
import { insertDevices, listQuery, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Condition = { field: string; operator: string; value?: unknown };
const where = (...conditions: Condition[]) => ({ operator: 'AND', conditions });
const include = [{ name: 'securityStatus', args: {} }];

// What the Firewall page sends (apps/web/src/components/security/FirewallPage.tsx FIREWALL_TILES).
const FIREWALL_TILES: Record<string, Condition | null> = {
  total: null,
  enabled: { field: 'securityStatus.firewallEnabled', operator: 'equals', value: true },
  disabled: { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false },
  // No-value operators carry an empty value, as the page's quick filter does.
  unknown: { field: 'securityStatus.firewallEnabled', operator: 'isNull', value: '' },
  notReported: { field: 'securityStatus.reported', operator: 'equals', value: false },
};

type Report = Partial<Omit<typeof securityStatus.$inferInsert, 'deviceId' | 'orgId'>>;

async function seed() {
  const f = await seedTwoPartners();
  const a = (hostname: string) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `reading-${hostname}`, osType: 'windows' as const });
  const [on, off, noFirewall, zeroAccounts, twoAccounts, unreported] = await insertDevices([
    a('firewall-on'), a('firewall-off'), a('no-readings'), a('zero-accounts'), a('two-accounts'), a('unreported'),
  ]);
  const report = (deviceId: string, r: Report) => getTestDb().insert(securityStatus).values({ provider: 'windows_defender', ...r, deviceId, orgId: f.p1.orgA });
  await report(on!, { firewallEnabled: true, localAdminSummary: { accounts: [{ username: 'a' }], localAccountCount: 3 } });
  await report(off!, { firewallEnabled: false, localAdminSummary: { adminCount: 1 } });
  // Reported, with neither a firewall reading nor an account summary.
  await report(noFirewall!, { firewallEnabled: null, localAdminSummary: null });
  // A summary that says no accounts.
  await report(zeroAccounts!, { firewallEnabled: true, localAdminSummary: { accounts: [], adminCount: 0, localAccountCount: 0 } });
  await report(twoAccounts!, { firewallEnabled: false, localAdminSummary: { accounts: [{ username: 'x' }, { username: 'y' }] } });
  return { f, on: on!, off: off!, noFirewall: noFirewall!, zeroAccounts: zeroAccounts!, twoAccounts: twoAccounts!, unreported: unreported! };
}

const pageQuery = (orgId: string) => listQuery({ scope: { orgIds: [orgId] }, include, pageSize: 25 });

async function counts(caller: Caller, orgId: string, conditions: Record<string, Condition | null>): Promise<Record<string, number>> {
  const body = {
    query: pageQuery(orgId),
    counts: Object.entries(conditions).map(([key, condition]) => (condition ? { key, filter: where(condition) } : { key })),
  };
  const res = await caller.post(body, '/query/counts');
  if (res.status !== 200) throw new Error(`counts: ${res.status} ${await res.text()}`);
  return (await res.json() as { counts: Record<string, number> }).counts;
}

type Row = { id: string; projections: { securityStatus: { reported: boolean; firewallEnabled: boolean | null; localAccounts: number | null; adminAccounts: number | null } } };

async function listed(caller: Caller, orgId: string, extra: Record<string, unknown> = {}): Promise<{ rows: Row[]; total: number }> {
  const res = await caller.post({ ...pageQuery(orgId), pageSize: 200, ...extra });
  if (res.status !== 200) throw new Error(`list: ${res.status} ${await res.text()}`);
  const body = await res.json() as { data: Row[]; pagination: { total: number } };
  return { rows: body.data, total: body.pagination.total };
}

const ids = (rows: Row[]) => rows.map((row) => row.id).sort();

describe('security readings a report can leave out (#14388)', () => {
  runDb('Firewall: the Unknown tile is the list total under the Unknown filter, and the tiles add up to the total', async () => {
    const d = await seed();
    const caller = await partnerCaller(d.f.p1.id);
    const tiles = await counts(caller, d.f.p1.orgA, FIREWALL_TILES);

    for (const [key, condition] of Object.entries(FIREWALL_TILES)) {
      const { total } = await listed(caller, d.f.p1.orgA, condition ? { filter: where(condition) } : {});
      expect({ key, total }).toEqual({ key, total: tiles[key] });
    }
    expect(tiles).toEqual({ total: 6, enabled: 2, disabled: 2, unknown: 1, notReported: 1 });
    expect(tiles.enabled! + tiles.disabled! + tiles.unknown! + tiles.notReported!).toBe(tiles.total);

    // Unknown is the reported device without a reading, never the device with no report.
    const unknown = await listed(caller, d.f.p1.orgA, { filter: where(FIREWALL_TILES.unknown!) });
    expect(ids(unknown.rows)).toEqual([d.noFirewall]);
    const all = new Map((await listed(caller, d.f.p1.orgA)).rows.map((row) => [row.id, row.projections.securityStatus]));
    expect(all.get(d.noFirewall)).toMatchObject({ reported: true, firewallEnabled: null });
    expect(all.get(d.unreported)).toMatchObject({ reported: false, firewallEnabled: null });
  });

  runDb('Firewall CSV: Unknown for the reported device without a reading, Not reported for the one with no report', async () => {
    const d = await seed();
    const caller = await partnerCaller(d.f.p1.id);
    const res = await caller.post({
      query: { ...pageQuery(d.f.p1.orgA), sort: { key: 'hostname', dir: 'asc' } },
      columns: ['hostname'],
      projectionColumns: [{ header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' }],
    }, '/query/export');
    expect(res.status).toBe(200);
    // The test rows hold no comma, quote or newline, so a line split is exact.
    const [header, ...rows] = (await res.text()).split('\n').map((line) => line.split(',').map((cell) => cell.replace(/^"|"$/g, '')));
    expect(header).toEqual(['Device', 'Hostname', 'Firewall']);
    expect(Object.fromEntries(rows.map(([host, , firewall]) => [host, firewall]))).toEqual({
      'reading-firewall-on': 'Yes',
      'reading-firewall-off': 'No',
      'reading-no-readings': 'Unknown',
      'reading-zero-accounts': 'Yes',
      'reading-two-accounts': 'No',
      'reading-unreported': 'Not reported',
    });
  });

  runDb('Password policy: no account summary is no count (null), a summary that says 0 is 0', async () => {
    const d = await seed();
    const caller = await partnerCaller(d.f.p1.id);
    const all = new Map((await listed(caller, d.f.p1.orgA)).rows.map((row) => [row.id, row.projections.securityStatus]));
    expect(all.get(d.noFirewall)).toMatchObject({ reported: true, localAccounts: null, adminAccounts: null });
    expect(all.get(d.zeroAccounts)).toMatchObject({ reported: true, localAccounts: 0, adminAccounts: 0 });
    expect(all.get(d.twoAccounts)).toMatchObject({ localAccounts: 2, adminAccounts: 2 });
    expect(all.get(d.on)).toMatchObject({ localAccounts: 3, adminAccounts: 1 });
    expect(all.get(d.unreported)).toMatchObject({ reported: false, localAccounts: null, adminAccounts: null });

    // `equals 0` and `less than` match the device that said 0, not the one that said nothing.
    for (const field of ['securityStatus.localAccounts', 'securityStatus.adminAccounts']) {
      const zero = await listed(caller, d.f.p1.orgA, { filter: where({ field, operator: 'equals', value: 0 }) });
      expect({ field, ids: ids(zero.rows) }).toEqual({ field, ids: [d.zeroAccounts] });
      const below = await listed(caller, d.f.p1.orgA, { filter: where({ field, operator: 'lessThan', value: 1 }) });
      expect({ field, ids: ids(below.rows) }).toEqual({ field, ids: [d.zeroAccounts] });
      const notTwo = await listed(caller, d.f.p1.orgA, { filter: where({ field, operator: 'notEquals', value: 2 }) });
      // Neither the device without a summary nor the one without a report.
      expect({ field, ids: ids(notTwo.rows) }).toEqual({ field, ids: [d.on, d.off, d.zeroAccounts].sort() });
    }

    // A sort puts the devices without a count last, in both directions.
    for (const dir of ['asc', 'desc'] as const) {
      const sorted = (await listed(caller, d.f.p1.orgA, { sort: { key: 'securityStatus.localAccounts', dir } })).rows;
      const values = sorted.map((row) => row.projections.securityStatus.localAccounts);
      expect({ dir, values }).toEqual({ dir, values: dir === 'asc' ? [0, 1, 2, 3, null, null] : [3, 2, 1, 0, null, null] });
    }
  });
});
