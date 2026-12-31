/**
 * GET /network/assets (#15699): every sort key of the contract, and the search, on a real database. The callers R1 to
 * R7 are asked again with a search that matches every asset and with an order that joins another table.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  NETWORK_ASSET_APPROVALS,
  NETWORK_ASSET_MONITORING,
  SNMP_COLLECTION_STATES,
  type NetworkAssetListRow,
} from '@breeze/shared';
import { discoveredAssets, discoveryJobs, discoveryProfiles, networkMonitors, snmpDevices } from '../../db/schema';
import { maskOidShapedModel } from '../../services/assetIdentity';
import { createDevice, createSite } from './db-utils';
import { allPages, ask, callersFixture, describeNetworkAssetCallers, listOf } from './networkAssetListFixtures';
import { getTestDb } from './setup';

describeNetworkAssetCallers('a search that matches every asset', { search: 'everywhere' });
describeNetworkAssetCallers('sorted by organization', { sortBy: 'organization', sortDir: 'asc' });

const natural = new Intl.Collator('und', { numeric: true, sensitivity: 'base' });
type Value = string | number | null;
const byText = (a: Value, b: Value) => natural.compare(String(a), String(b));
const byNumber = (a: Value, b: Value) => Number(a) - Number(b);
const byBytes = (a: Value, b: Value) => (String(a) < String(b) ? -1 : Number(String(a) !== String(b)));
/** An address as a number, IPv4 before IPv6. */
const address = (ip: string | null): Value => {
  if (!ip) return null;
  if (ip.includes(':')) return 2 ** 33;
  return ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
};
const rank = (list: readonly string[], value: string): number => list.indexOf(value);

/** What each key orders by, read from the row a caller gets, so an order always fits the cells it is shown with. */
const KEYS: Record<string, { value: (row: NetworkAssetListRow) => Value | Value[]; compare: (a: Value, b: Value) => number }> = {
  name: { value: (r) => r.name, compare: byText },
  organization: { value: (r) => r.orgName, compare: byText },
  site: { value: (r) => r.siteName, compare: byText },
  manufacturer: { value: (r) => r.manufacturer?.trim() || null, compare: byText },
  model: { value: (r) => r.model, compare: byText },
  linkedDevice: { value: (r) => r.facts!.linkedDevice?.name ?? null, compare: byText },
  profile: { value: (r) => r.facts!.profile?.name ?? null, compare: byText },
  type: { value: (r) => r.facts!.type, compare: byBytes },
  mac: { value: (r) => r.facts!.macAddress, compare: byBytes },
  ip: { value: (r) => address(r.ipAddress), compare: byNumber },
  approval: { value: (r) => rank(NETWORK_ASSET_APPROVALS, r.facts!.approvalStatus), compare: byNumber },
  monitoring: { value: (r) => rank(NETWORK_ASSET_MONITORING, r.facts!.monitoring), compare: byNumber },
  collection: { value: (r) => rank(SNMP_COLLECTION_STATES, r.facts!.collection), compare: byNumber },
  snmp: { value: (r) => (r.facts!.snmp?.lastPolledAt ? Date.parse(r.facts!.snmp.lastPolledAt) : null), compare: byNumber },
  checks: {
    value: ({ facts }) => (facts!.checks.total === 0 ? [null, null] : [facts!.checks.active, facts!.checks.total]),
    compare: byNumber,
  },
  lastSeen: { value: (r) => Date.parse(r.facts!.lastSeenAt ?? r.facts!.firstSeenAt), compare: byNumber },
};

/** The rows as the contract orders them: empty last both ways, then the id in the direction of the sort. */
function ordered(rows: NetworkAssetListRow[], key: string, dir: 'asc' | 'desc'): string[] {
  const { value, compare } = KEYS[key]!;
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [left, right] = [[value(a)].flat(), [value(b)].flat()];
    for (let i = 0; i < left.length; i++) {
      const [x, y] = [left[i]!, right[i]!];
      if (x === null || y === null) {
        if (x !== y) return x === null ? 1 : -1;
        continue;
      }
      const result = compare(x, y);
      if (result !== 0) return result * sign;
    }
    return byBytes(a.id, b.id) * sign;
  }).map((row) => row.id);
}

describe('GET /network/assets: order', () => {
  it('every sort key, both ways: each row once over all pages, empty values last, ties by id', async () => {
    const f = await callersFixture({ scope: 'partner' });
    const db = getTestDb();
    const orgId = f.a.id;
    const lab = (await createSite({ orgId, name: 'Lab 10' })).id;
    const office = (await createSite({ orgId, name: 'lab 9' })).id;
    const siteOf = (i: number) => (i % 2 === 0 ? lab : office);
    const profileJobs: string[] = [];
    const linked: string[] = [];
    for (const siteId of [lab, office]) {
      const [profile] = await db.insert(discoveryProfiles).values({ orgId, siteId, name: siteId === lab ? 'Scan 10' : 'scan 9' }).returning();
      const [job] = await db.insert(discoveryJobs).values({ orgId, siteId, profileId: profile!.id }).returning();
      profileJobs.push(job!.id);
      linked.push((await createDevice({ orgId, siteId, hostname: siteId === lab ? 'pc-10' : 'PC-9' })).id);
    }
    const pick = <T,>(list: readonly T[], i: number): T => list[i % list.length]!;
    const assets = await db.insert(discoveredAssets).values(Array.from({ length: 24 }, (_, i) => ({
      orgId,
      siteId: siteOf(i),
      label: pick(['sw-2', 'sw-10', 'SW-2', null, 'ap'], i),
      ipAddress: i === 5 ? null : i === 6 ? 'fe80::1' : `10.0.0.${i + 1}`,
      ...(i === 5 ? { source: 'manual' as const, url: 'https://example.com' } : {}),
      macAddress: pick([null, '00:00:0c:00:00:02', '00:00:0c:00:00:01'], i),
      manufacturer: pick([null, 'Cisco', 'aruba', '  ', 'Zyxel'], i),
      model: pick(['M10', 'M9', '1.3.6.1.4.1.9', null], i),
      assetType: pick(['switch', 'access_point', 'nas', 'unknown'] as const, i),
      approvalStatus: pick(['dismissed', 'approved', 'pending'] as const, i),
      linkedDeviceId: i % 5 === 0 ? pick(linked, i) : null,
      lastJobId: i % 3 === 0 ? pick(profileJobs, i) : null,
      firstSeenAt: new Date(Date.UTC(2026, 10, 1 + (i % 4))),
      lastSeenAt: i % 3 === 0 ? null : new Date(Date.UTC(2026, 10, 1 + (i % 5))),
    }))).returning();
    const polled = new Date('2026-12-01T00:00:00Z');
    const enrollments = [
      { isActive: true, lastPolled: polled, lastStatus: 'online' }, { isActive: true, lastPolled: null, lastStatus: null },
      { isActive: true, lastPolled: new Date('2026-12-02T00:00:00Z'), lastStatus: 'offline' }, { isActive: false, lastPolled: polled, lastStatus: 'online' },
      { isActive: true, lastPolled: polled, lastStatus: 'warning' }, { isActive: true, lastPolled: null, lastStatus: 'no_template' },
      { isActive: true, lastPolled: null, lastStatus: 'no_agent_in_site' },
    ];
    await db.insert(snmpDevices).values(assets.slice(0, 14).map((asset, i) => ({
      orgId, assetId: asset.id, name: 'x', ipAddress: '10.0.0.1', snmpVersion: 'v2c', ...pick(enrollments, i),
    })));
    await db.insert(networkMonitors).values(assets.slice(10, 20).flatMap((asset, i) => Array.from({ length: 1 + (i % 3) }, (_, n) => ({
      orgId, siteId: asset.siteId, assetId: asset.id, name: 'x', monitorType: 'icmp_ping' as const, target: 'x', isActive: n < i % 2,
    }))));

    const { rows: all, total } = await allPages(f.client, {});
    expect(total).toBe(32);
    // The fixture holds what the orders have to tell apart.
    expect(new Set(all.map((row) => row.facts!.collection))).toEqual(new Set(SNMP_COLLECTION_STATES));
    expect(new Set(all.map((row) => row.facts!.monitoring))).toEqual(new Set(NETWORK_ASSET_MONITORING));

    for (const key of Object.keys(KEYS)) {
      for (const sortDir of ['asc', 'desc'] as const) {
        const { rows } = await allPages(f.client, { sortBy: key, sortDir });
        const at = (id: string) => `${JSON.stringify(KEYS[key]!.value(all.find((row) => row.id === id)!))} ${id}`;
        expect(rows.map((row) => at(row.id)), `${key} ${sortDir}`).toEqual(ordered(all, key, sortDir).map(at));
      }
    }
  });

  it('refuses the sort keys of Printers', async () => {
    const f = await callersFixture({ scope: 'organization' });
    const res = await ask(f.client, { sortBy: 'supplies' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', error: expect.stringContaining('"supplies"') });
  });
});

describe('GET /network/assets: search', () => {
  let f: Awaited<ReturnType<typeof callersFixture>>;
  let siteId: string;
  const seed = (values: Partial<typeof discoveredAssets.$inferInsert>) =>
    getTestDb().insert(discoveredAssets).values({ orgId: f.a.id, siteId, source: 'manual', url: 'https://example.com', ...values });
  const found = async (search: string) => {
    const { data, total } = await listOf(f.client, { search, siteId, sortBy: 'name', sortDir: 'asc' });
    expect(total).toBe(data.length);
    return data.map((row) => row.name);
  };
  beforeEach(async () => {
    f = await callersFixture({ scope: 'partner' });
    siteId = (await createSite({ orgId: f.a.id, name: 'Lab' })).id;
  });

  it('finds a part of each of the six columns, in any case, and nothing else', async () => {
    await seed({ label: 'by label Quux' });
    await seed({ label: 'by host', hostname: 'quux.example.com' });
    await seed({ label: 'by ip', ipAddress: '10.77.0.12' });
    await seed({ label: 'by mac', macAddress: '0A:77:CC:00:00:01' });
    await seed({ label: 'by maker', manufacturer: 'Quuxtron' });
    await seed({ label: 'by model', model: 'X-QUUX-9' });
    await seed({ label: 'other', notes: 'quux', netbiosName: 'QUUX' });
    expect(await found('quUX')).toEqual(['by host', 'by label Quux', 'by maker', 'by model']);
    expect(await found('77.0.1')).toEqual(['by ip']);
    expect(await found('77:cc')).toEqual(['by mac']);
    expect(await found('nothing like it')).toEqual([]);
  });

  it('does not take the end of an address for its mask', async () => {
    await seed({ label: 'by ip', ipAddress: '10.77.0.12' });
    expect(await found('/32')).toEqual([]);
  });

  it.each([['50%', '50% off', '50 off'], ['a_b', 'a_b', 'axb'], ['c\\d', 'c\\d', 'cd']])(
    'finds %s as typed', async (search, hit, miss) => {
      await seed({ label: hit });
      await seed({ label: miss });
      expect(await found(search)).toEqual([hit]);
    });

  it('does not find a model by the SNMP object id it hides', async () => {
    const models = ['1.3.6.1.4.1.9', ' .1.3.6.1 ', '1.3.6-B', '2.3.6.1', 'v1.3.6'];
    for (const model of models) await seed({ label: 'x', model });
    const shown = models.filter((model) => maskOidShapedModel(model) !== null);
    expect(shown).toHaveLength(3);
    const byModel = await listOf(f.client, { siteId, search: '3.6' });
    expect(byModel.data.map((row) => row.model).sort()).toEqual([...shown].sort());
    expect(byModel.total).toBe(shown.length);
  });

  it('narrows together with monitored', async () => {
    await seed({ label: 'quux' });
    expect((await listOf(f.client, { siteId, search: 'quux', monitored: true })).total).toBe(0);
    expect((await listOf(f.client, { siteId, search: 'quux' })).total).toBe(1);
  });
});
