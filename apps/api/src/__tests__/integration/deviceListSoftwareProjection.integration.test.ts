/**
 * The `software` projection of `POST /devices/query` (feature #13852 W4a)
 * against real Postgres as `breeze_app`, through the real auth middleware and
 * request RLS context: one row per device, same-installation matching, the
 * version sort and filter fields, and the list's own exclusions and scope.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { devices, softwareInventory } from '../../db/schema';
import { idsOf, insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Install { deviceId: string; orgId: string; name: string; version?: string | null; vendor?: string | null; lastSeen?: Date }

async function installs(rows: Install[]): Promise<void> {
  await getTestDb().insert(softwareInventory).values(rows.map((row) => ({
    deviceId: row.deviceId,
    orgId: row.orgId,
    name: row.name,
    version: row.version ?? null,
    vendor: row.vendor ?? null,
    lastSeen: row.lastSeen ?? new Date('2026-12-01T10:00:00Z'),
  })));
}

interface SoftwareValue { installed: boolean; versions: string[]; lastSeen: string | null }

async function page(caller: Caller, body: Record<string, unknown>) {
  const res = await caller.post(listQuery(body));
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: Array<{ id: string; projections?: { software?: SoftwareValue } }>; pagination: { total: number | null } };
  return {
    ids: json.data.map((row) => row.id),
    total: json.pagination.total,
    software: Object.fromEntries(json.data.map((row) => [row.id, row.projections?.software])) as Record<string, SoftwareValue | undefined>,
  };
}

const include = (args: Record<string, unknown>) => [{ name: 'software', args }];
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const installed = { field: 'software.app.installed', operator: 'equals', value: true };

describe('POST /devices/query: software projection', () => {
  runDb('one row per device: two versions are one row, highest first, and the total counts devices', async () => {
    const f = await seedTwoPartners();
    const [a, b, none] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'sw-a' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'sw-b' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'sw-c' },
    ]);
    await installs([
      { deviceId: a!, orgId: f.p1.orgA, name: 'Foo Browser', version: '1.9', lastSeen: new Date('2026-11-01T08:00:00Z') },
      { deviceId: a!, orgId: f.p1.orgA, name: 'Foo Browser', version: '10.0', lastSeen: new Date('2026-12-02T09:30:00Z') },
      { deviceId: a!, orgId: f.p1.orgA, name: 'Foo Browser', version: '10.0' },
      { deviceId: a!, orgId: f.p1.orgA, name: 'Other App', version: '99.0' },
      { deviceId: b!, orgId: f.p1.orgA, name: 'foo browser', version: '2.0' },
    ]);
    const partner = await partnerCaller(f.p1.id);

    const matching = await page(partner, { include: include({ name: 'FOO BROWSER' }), filter: where(installed) });
    expect({ ids: matching.ids, total: matching.total }).toEqual({ ids: [a, b], total: 2 });
    expect(matching.software[a!]).toEqual({ installed: true, versions: ['10.0', '1.9'], lastSeen: '2026-12-02T09:30:00.000Z' });
    expect(matching.software[b!]).toMatchObject({ installed: true, versions: ['2.0'] });

    const all = await page(partner, { include: include({ name: 'Foo Browser' }) });
    expect({ ids: all.ids, total: all.total }).toEqual({ ids: [a, b, none], total: 3 });
    expect(all.software[none!]).toEqual({ installed: false, versions: [], lastSeen: null });

    const without = await page(partner, {});
    expect(without.software[a!]).toBeUndefined();
  });

  runDb('sorts by the highest version; devices without a version sort last in both directions', async () => {
    const f = await seedTwoPartners();
    const [ten, two, none, versionless, blankVersion] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    await installs([
      { deviceId: ten!, orgId: f.p1.orgA, name: 'App', version: '1.9' },
      { deviceId: ten!, orgId: f.p1.orgA, name: 'App', version: '10.0' },
      { deviceId: two!, orgId: f.p1.orgA, name: 'App', version: '2.0' },
      { deviceId: versionless!, orgId: f.p1.orgA, name: 'App', version: null },
      { deviceId: blankVersion!, orgId: f.p1.orgA, name: 'App', version: '   ' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const blanks = [none!, versionless!, blankVersion!].sort();
    const asc = await page(partner, { include: include({ name: 'App' }), sort: { key: 'software.app.version', dir: 'asc' } });
    expect(asc.ids).toEqual([two, ten, ...blanks]);
    const desc = await page(partner, { include: include({ name: 'App' }), sort: { key: 'software.app.version', dir: 'desc' } });
    expect(desc.ids).toEqual([ten, two, ...[...blanks].reverse()]);
    expect(desc.software[versionless!]).toMatchObject({ installed: true, versions: [] });
    expect(desc.software[blankVersion!]).toMatchObject({ installed: true, versions: [] });
    expect(desc.software[none!]).toEqual({ installed: false, versions: [], lastSeen: null });
    expect(desc.total).toBe(5);
  });

  runDb('an absent vendor matches any vendor; an empty vendor matches only installations with none', async () => {
    const f = await seedTwoPartners();
    const [acme, nullVendor, emptyVendor] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'v-a' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'v-b' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'v-c' },
    ]);
    await installs([
      { deviceId: acme!, orgId: f.p1.orgA, name: 'Tool', vendor: 'Acme Software', version: '1.0' },
      { deviceId: nullVendor!, orgId: f.p1.orgA, name: 'Tool', vendor: null, version: '2.0' },
      { deviceId: emptyVendor!, orgId: f.p1.orgA, name: 'Tool', vendor: '', version: '3.0' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const ids = async (args: Record<string, unknown>) => (await page(partner, { include: include(args), filter: where(installed) })).ids;
    expect(await ids({ name: 'Tool' })).toEqual([acme, nullVendor, emptyVendor]);
    expect(await ids({ name: 'Tool', vendor: '' })).toEqual([nullVendor, emptyVendor]);
    expect(await ids({ name: 'Tool', vendor: 'ACME SOFTWARE' })).toEqual([acme]);

    const shown = await page(partner, { include: include({ name: 'Tool', vendor: '' }) });
    expect(shown.software[acme!]).toEqual({ installed: false, versions: [], lastSeen: null });
    expect(shown.software[nullVendor!]).toMatchObject({ installed: true, versions: ['2.0'] });
  });

  runDb('name, vendor and version are matched on the same installation row', async () => {
    const f = await seedTwoPartners();
    const [mixed, exact] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'row-a' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'row-b' },
    ]);
    await installs([
      { deviceId: mixed!, orgId: f.p1.orgA, name: 'Tool', vendor: 'Acme', version: '1.0' },
      { deviceId: mixed!, orgId: f.p1.orgA, name: 'Tool', vendor: 'Other', version: '5.0' },
      { deviceId: mixed!, orgId: f.p1.orgA, name: 'Unrelated', vendor: 'Acme', version: '9.0' },
      { deviceId: exact!, orgId: f.p1.orgA, name: 'Tool', vendor: 'Acme', version: '5.0' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const atLeast = (version: string) => where({ field: 'software.app.version', operator: 'atLeast', value: version });
    const ids = async (args: Record<string, unknown>, version: string) =>
      (await page(partner, { include: include(args), filter: atLeast(version) })).ids;

    expect(await ids({ name: 'Tool', vendor: 'Acme' }, '5.0')).toEqual([exact]);
    expect(await ids({ name: 'Tool' }, '5.0')).toEqual([mixed, exact]);
    expect(await ids({ name: 'Tool' }, '9.0')).toEqual([]);
    expect(await ids({ name: 'Unrelated' }, '9.0')).toEqual([mixed]);

    const shown = await page(partner, { include: include({ name: 'Tool', vendor: 'Acme' }) });
    expect(shown.software[mixed!]).toMatchObject({ versions: ['1.0'] });
  });

  runDb('software.app.version takes equals, in, below and atLeast', async () => {
    const f = await seedTwoPartners();
    const [v120, v110, v2, beta] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ver-a' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ver-b' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ver-c' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ver-d' },
    ]);
    await installs([
      { deviceId: v120!, orgId: f.p1.orgA, name: 'App', version: '1.2.0' },
      { deviceId: v110!, orgId: f.p1.orgA, name: 'App', version: '1.10' },
      { deviceId: v2!, orgId: f.p1.orgA, name: 'App', version: '2.0' },
      { deviceId: beta!, orgId: f.p1.orgA, name: 'App', version: 'Beta' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const ids = async (operator: string, value: unknown) => (await page(partner, {
      include: include({ name: 'App' }),
      filter: where({ field: 'software.app.version', operator, value }),
    })).ids;
    expect(await ids('equals', '1.2')).toEqual([v120]);
    expect(await ids('equals', 'beta')).toEqual([beta]);
    expect(await ids('in', ['1.10', 'beta'])).toEqual([v110, beta]);
    expect(await ids('below', '2')).toEqual([v120, v110]);
    expect(await ids('atLeast', '1.10')).toEqual([v110, v2]);
  });

  runDb('Quick Support, parked and decommissioned devices stay out, as on the base list', async () => {
    const f = await seedTwoPartners();
    const [managed, ephemeral, decommissioned] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    await installs([
      { deviceId: managed!, orgId: f.p1.orgA, name: 'App', version: '1.0' },
      { deviceId: ephemeral!, orgId: f.p1.orgA, name: 'App', version: '9.0' },
      { deviceId: decommissioned!, orgId: f.p1.orgA, name: 'App', version: '8.0' },
      { deviceId: parked, orgId: f.p1.holding, name: 'App', version: '7.0' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const body = {
      include: include({ name: 'App' }),
      filter: { operator: 'OR', conditions: [installed, { field: 'software.app.version', operator: 'atLeast', value: '0' }] },
      sort: { key: 'software.app.version', dir: 'desc' },
    };
    const listed = await page(partner, body);
    expect({ ids: listed.ids, total: listed.total }).toEqual({ ids: [managed], total: 1 });
    const withDecommissioned = await page(partner, { ...body, includeDecommissioned: true });
    expect({ ids: withDecommissioned.ids, total: withDecommissioned.total }).toEqual({ ids: [decommissioned, managed], total: 2 });
  });

  runDb('another partner\'s devices and sites outside the allowlist stay out', async () => {
    const f = await seedTwoPartners();
    const [allowed, otherSite] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
    ]);
    const [foreign] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);
    await installs([
      { deviceId: allowed!, orgId: f.p1.orgA, name: 'App', version: '1.0' },
      { deviceId: otherSite!, orgId: f.p1.orgA, name: 'App', version: '2.0' },
      { deviceId: foreign!, orgId: f.p2.orgC, name: 'App', version: '3.0' },
    ]);
    const body = { include: include({ name: 'App' }), filter: where(installed), sort: { key: 'software.app.version', dir: 'desc' } };

    const partner = await page(await partnerCaller(f.p1.id), body);
    expect({ ids: partner.ids, total: partner.total }).toEqual({ ids: [otherSite, allowed], total: 2 });
    const restricted = await page(await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), body);
    expect({ ids: restricted.ids, total: restricted.total }).toEqual({ ids: [allowed], total: 1 });
    const noSites = await page(await orgCaller(f.p1.id, f.p1.orgA, []), body);
    expect({ ids: noSites.ids, total: noSites.total }).toEqual({ ids: [], total: 0 });
    const otherPartner = await page(await partnerCaller(f.p2.id), body);
    expect(otherPartner.ids).toEqual([foreign]);
  });

  runDb('refuses a projection field, a projection sort key or bad args with 400 INVALID_LIST_QUERY', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const cases: Array<[Record<string, unknown>, Array<string | number>]> = [
      [{ filter: where(installed) }, ['filter', 'conditions', 0, 'field']],
      [{ sort: { key: 'software.app.version', dir: 'asc' } }, ['sort', 'key']],
      [{ include: include({ vendor: 'x' }) }, ['include', 0, 'args']],
      [{ include: include({ name: 'App' }), filter: where({ field: 'software.app.version', operator: 'below', value: 'beta' }) }, ['filter', 'conditions', 0]],
    ];
    for (const [body, path] of cases) {
      const res = await partner.post(listQuery(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path } });
    }
    expect((await idsOf(await partner.post(listQuery({ include: include({ name: 'App' }) })))).total).toBe(1);
  });
});
