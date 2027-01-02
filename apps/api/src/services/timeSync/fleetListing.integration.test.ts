import '../../__tests__/integration/setup';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import type { TimeSyncDomainRole, TimeSyncFindingCode } from '@breeze/shared';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { devices, deviceTimeStatus } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  createOrganization,
  createPartner,
  createSite,
} from '../../__tests__/integration/db-utils';
import { getTestDb } from '../../__tests__/integration/setup';
import { exportCurrentTimeCsv, exportHistoryTimeCsv } from './exports';
import {
  FLEET_TIME_SORT_KEYS,
  listFleetTimeStatus,
  type FleetTimeFilters,
  type FleetTimeListFilters,
} from './fleet';
import { listFleetTimeDomains } from './fleetDomains';
import { getDeviceTimeStatusViews } from './view';

// The real view, counted.
vi.mock('./view', async (original) => {
  const real = await original<typeof import('./view')>();
  return { ...real, getDeviceTimeStatusViews: vi.fn(real.getDeviceTimeStatusViews) };
});

interface Seed {
  id?: string;
  hostname: string;
  displayName?: string;
  removed?: boolean;
  /** Absent: the device never reported. */
  status?: {
    role?: TimeSyncDomainRole;
    source?: string | null;
    findings?: TimeSyncFindingCode[];
    unavailable?: boolean;
    minutesAgo?: number;
  };
}

async function addDevices(orgId: string, siteId: string, seeds: Seed[]) {
  for (const seed of seeds) {
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        ...(seed.id ? { id: seed.id } : {}),
        orgId,
        siteId,
        agentId: randomUUID(),
        hostname: seed.hostname,
        displayName: seed.displayName ?? null,
        status: seed.removed ? 'decommissioned' : 'online',
        osType: 'windows',
        osVersion: 'Server',
        architecture: 'x64',
        agentVersion: '1.0.0',
      })
      .returning();
    if (!seed.status) continue;
    const at = new Date(Date.now() - (seed.status.minutesAgo ?? 0) * 60_000);
    await getTestDb()
      .insert(deviceTimeStatus)
      .values({
        deviceId: device!.id,
        orgId,
        collectedAt: at,
        receivedAt: at,
        statusMethod: seed.status.unavailable ? 'unavailable' : 'provider_api',
        findings: seed.status.findings ?? [],
        source: seed.status.source ?? null,
        domainDns: 'corp.example',
        domainRole: seed.status.role ?? 'member',
        pdcName: 'PDC',
        timezoneAutoUpdate: 'on',
      });
  }
}

async function fixture() {
  const partner = (await createPartner())!;
  const a = (await createOrganization({ partnerId: partner.id, name: 'Alpha' }))!;
  const b = (await createOrganization({ partnerId: partner.id, name: 'Beta' }))!;
  const near = (await createSite({ orgId: a.id, name: 'Near' }))!;
  const far = (await createSite({ orgId: a.id, name: 'Far' }))!;
  const other = (await createSite({ orgId: b.id, name: 'Other' }))!;
  await addDevices(a.id, near.id, [
    { hostname: 'pc-10', status: { source: 'zeta', minutesAgo: 30, findings: ['sync_stale'] } },
    { hostname: 'pc-2', displayName: 'Front desk 100%', status: { source: 'alpha', minutesAgo: 10 } },
    { hostname: 'pc-3', status: { source: null, minutesAgo: 20, findings: ['source_local_clock'], role: 'pdc_emulator' } },
    { hostname: 'pc-silent' },
    { hostname: 'pc-old', removed: true, status: { source: 'alpha', minutesAgo: 9000, role: 'forest_root_pdc_emulator' } },
  ]);
  await addDevices(a.id, far.id, [
    { hostname: 'pc-far', displayName: 'Front door', status: { source: 'alpha', minutesAgo: 5, unavailable: true, role: 'dc' } },
  ]);
  await addDevices(b.id, other.id, [
    { hostname: 'pc-b', displayName: 'Front of Beta', status: { source: 'alpha', minutesAgo: 1 } },
  ]);
  const orgIds = [a.id, b.id];
  const context: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds,
    accessiblePartnerIds: [partner.id], currentPartnerId: partner.id,
  };
  const auth = {
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds,
    orgCondition: (column: never) => inArray(column, orgIds),
    canAccessOrg: (id: string) => orgIds.includes(id),
  } as unknown as AuthContext;
  const orgContext: DbAccessContext = {
    scope: 'organization', orgId: a.id, accessibleOrgIds: [a.id],
    accessiblePartnerIds: [], currentPartnerId: partner.id,
  };
  const siteAuth = {
    scope: 'organization', orgId: a.id, accessibleOrgIds: [a.id], allowedSiteIds: [near.id],
    orgCondition: (column: never) => eq(column, a.id),
    canAccessOrg: (id: string) => id === a.id,
  } as unknown as AuthContext;
  return { a, b, near, other, context, auth, orgContext, siteAuth };
}

const hosts = async (filters: FleetTimeListFilters, auth: AuthContext) => {
  const { data, total } = await listFleetTimeStatus(filters, auth);
  return { total, hosts: data.map((row) => row.hostname) };
};

it('gives a caller without the new parameters the same devices in the same order, removed ones too', async () => {
  const f = await fixture();
  await withDbAccessContext(f.orgContext, async () => {
    // Domain, then the PDCs, then the hostname; a device without a report last.
    expect(await hosts({ siteId: f.near.id }, f.siteAuth)).toEqual({
      total: 5,
      hosts: ['pc-old', 'pc-3', 'pc-10', 'pc-2', 'pc-silent'],
    });
    const { data } = await listFleetTimeStatus({ role: 'forest_root_pdc_emulator' }, f.siteAuth);
    expect(data).toMatchObject([{ hostname: 'pc-old', displayName: null, status: 'decommissioned' }]);
  });
});

it('searches, sorts and pages inside the organization and the sites of the person', async () => {
  const f = await fixture();
  const base = { includeDecommissioned: false, search: 'PC-', sort: 'device', sortDir: 'desc' } as const;
  await withDbAccessContext(f.orgContext, async () => {
    // By the name on screen: "Front desk" stands before the hostnames, and 3 before 10.
    expect(await hosts(base, f.siteAuth)).toEqual({ total: 4, hosts: ['pc-silent', 'pc-10', 'pc-3', 'pc-2'] });
    expect(await hosts({ ...base, limit: 3 }, f.siteAuth)).toEqual({ total: 4, hosts: ['pc-silent', 'pc-10', 'pc-3'] });
    expect(await hosts({ ...base, limit: 3, page: 2 }, f.siteAuth)).toEqual({ total: 4, hosts: ['pc-2'] });
    // The display name, any case. The other site and the other organization have such a device too.
    expect(await hosts({ search: 'fRONT' }, f.siteAuth)).toEqual({ total: 1, hosts: ['pc-2'] });
    // The wildcards of LIKE are plain characters.
    expect(await hosts({ search: '100%' }, f.siteAuth)).toEqual({ total: 1, hosts: ['pc-2'] });
    for (const search of ['%', '_', '\\'])
      expect((await hosts({ search }, f.siteAuth)).total, search).toBe(search === '%' ? 1 : 0);
  });
  await withDbAccessContext(f.context, async () => {
    expect((await hosts({ search: 'front' }, f.auth)).total).toBe(3);
    expect((await hosts({ search: 'front', orgId: f.a.id }, f.auth)).total).toBe(2);
  });
});

it('takes several devices inside the organization and the sites of the person, with search, order and paging', async () => {
  const f = await fixture();
  const all = await getTestDb().select({ id: devices.id, hostname: devices.hostname }).from(devices);
  const ids = (...names: string[]) => names.map((name) => all.find((row) => row.hostname === name)!.id);
  const nobody = randomUUID();
  // Two that the person may see, one of another site, one of another organization, one that is nowhere.
  const ticked = [...ids('pc-10', 'pc-2', 'pc-far', 'pc-b'), nobody];
  await withDbAccessContext(f.orgContext, async () => {
    const result = await listFleetTimeStatus({ deviceIds: ticked }, f.siteAuth);
    expect(result.data.map((row) => row.hostname)).toEqual(['pc-10', 'pc-2']);
    expect(result.total).toBe(2);
    // Nothing in the answer says which ids were left out.
    const text = JSON.stringify(result);
    for (const id of [...ids('pc-far', 'pc-b'), nobody]) expect(text).not.toContain(id);
    // The time source of the domain stays the one of the whole list.
    expect(result.domains).toMatchObject([{ pdcEnrolled: true, pdc: { hostname: 'pc-old' } }]);

    const page = (more: FleetTimeListFilters) =>
      hosts({ search: 'PC-', sort: 'device', sortDir: 'desc', limit: 2, ...more, deviceIds: [...ticked, ...ids('pc-3', 'pc-silent')] }, f.siteAuth);
    expect(await page({})).toEqual({ total: 4, hosts: ['pc-silent', 'pc-10'] });
    expect(await page({ page: 2 })).toEqual({ total: 4, hosts: ['pc-3', 'pc-2'] });
    expect(await page({ search: 'front' })).toEqual({ total: 1, hosts: ['pc-2'] });
    // Health and findings are decided outside the database; the ids narrow them too.
    expect(await page({ sort: 'health' })).toEqual({ total: 4, hosts: ['pc-3', 'pc-10'] });
    expect(await hosts({ health: 'unknown', deviceIds: ids('pc-2', 'pc-silent') }, f.siteAuth)).toEqual({ total: 1, hosts: ['pc-silent'] });
    for (const sort of [undefined, 'health'] as const)
      expect(await hosts({ sort, finding: 'sync_stale', deviceIds: ids('pc-10', 'pc-2', 'pc-far') }, f.siteAuth)).toEqual({ total: 1, hosts: ['pc-10'] });
    expect((await hosts({ finding: 'sync_stale', deviceIds: ids('pc-2') }, f.siteAuth)).total).toBe(0);
    // Only devices that the person may not see: an empty list.
    expect(await listFleetTimeStatus({ deviceIds: [...ids('pc-far', 'pc-b'), nobody] }, f.siteAuth))
      .toEqual({ data: [], total: 0, page: 1, limit: 50, domains: [] });
  });
  await withDbAccessContext(f.context, async () => {
    expect((await hosts({ deviceIds: ticked }, f.auth)).total).toBe(4);
    expect((await hosts({ deviceIds: ticked, orgId: f.b.id }, f.auth)).hosts).toEqual(['pc-b']);
  });
});

it.each([
  ['health', ['pc-2', 'pc-10', 'pc-3'], ['pc-silent']],
  ['role', ['pc-3', 'pc-2', 'pc-10'], ['pc-silent']],
  ['source', ['pc-2', 'pc-10'], ['pc-3', 'pc-silent']],
  ['received', ['pc-10', 'pc-3', 'pc-2'], ['pc-silent']],
] as const)('sorts by %s, a missing value last in both directions', async (sort, known, missing) => {
  const f = await fixture();
  await withDbAccessContext(f.orgContext, async () => {
    const read = (sortDir: 'asc' | 'desc') => hosts({ sort, sortDir, includeDecommissioned: false }, f.siteAuth);
    const [asc, desc] = [await read('asc'), await read('desc')];
    expect(asc).toEqual({ total: 4, hosts: [...known, ...missing] });
    expect(desc.total).toBe(4);
    expect(desc.hosts.slice(known.length)).toEqual([...missing]);
    // Equal values (two members) keep the order of their names in both directions.
    expect(desc.hosts.slice(0, known.length)).toEqual(sort === 'role' ? ['pc-2', 'pc-10', 'pc-3'] : [...known].reverse());
  });
});

it('sorts by organization, then site', async () => {
  const f = await fixture();
  await withDbAccessContext(f.context, async () => {
    const read = async (sortDir: 'asc' | 'desc') =>
      (await listFleetTimeStatus({ sort: 'organization', sortDir, search: 'front' }, f.auth)).data.map((row) => row.siteName);
    expect(await read('asc')).toEqual(['Far', 'Near', 'Other']);
    expect(await read('desc')).toEqual(['Other', 'Near', 'Far']);
  });
});

it('gives every device once over the pages, in the written order, whatever the sort and the filters', async () => {
  const f = await fixture();
  const order: Record<(typeof FLEET_TIME_SORT_KEYS)[number], string[]> = {
    device: ['pc-2', 'pc-far', 'pc-b', 'pc-3', 'pc-10', 'pc-old', 'pc-silent'],
    organization: ['pc-far', 'pc-2', 'pc-3', 'pc-10', 'pc-old', 'pc-silent', 'pc-b'],
    health: ['pc-2', 'pc-b', 'pc-old', 'pc-10', 'pc-3', 'pc-far', 'pc-silent'],
    role: ['pc-old', 'pc-3', 'pc-far', 'pc-2', 'pc-b', 'pc-10', 'pc-silent'],
    source: ['pc-2', 'pc-far', 'pc-b', 'pc-old', 'pc-10', 'pc-3', 'pc-silent'],
    received: ['pc-old', 'pc-10', 'pc-3', 'pc-2', 'pc-far', 'pc-b', 'pc-silent'],
  };
  const chosen: Array<[FleetTimeFilters, string[]]> = [
    [{}, order.device],
    [{ health: 'healthy' }, ['pc-2', 'pc-b', 'pc-old']],
    [{ finding: 'sync_stale' }, ['pc-10']],
  ];
  await withDbAccessContext(f.context, async () => {
    for (const sort of FLEET_TIME_SORT_KEYS)
      for (const [filters, devicesOfFilter] of chosen) {
        const expected = order[sort].filter((host) => devicesOfFilter.includes(host));
        const paged: string[] = [];
        for (let page = 1; page <= expected.length + 1; page++) {
          const one = await hosts({ ...filters, sort, page, limit: 1 }, f.auth);
          expect(one.total).toBe(expected.length);
          paged.push(...one.hosts);
        }
        expect(paged, `${sort} ${JSON.stringify(filters)}`).toEqual(expected);
      }
  });
});

it('puts devices of the same health in the order of the names on screen, in both directions', async () => {
  const f = await fixture();
  // Their ids stand the other way round.
  await addDevices(f.a.id, f.near.id, [
    { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', hostname: 'pc-1', displayName: '  ', status: {} },
    { id: '00000000-0000-4000-8000-000000000001', hostname: 'pc-11', status: {} },
  ]);
  await withDbAccessContext(f.orgContext, async () => {
    const read = (sortDir: 'asc' | 'desc') => hosts({ sort: 'health', sortDir, includeDecommissioned: false }, f.siteAuth);
    // Healthy: "Front desk 100%", pc-1 (its display name is blank), pc-11.
    expect(await read('asc')).toEqual({ total: 6, hosts: ['pc-2', 'pc-1', 'pc-11', 'pc-10', 'pc-3', 'pc-silent'] });
    expect(await read('desc')).toEqual({ total: 6, hosts: ['pc-3', 'pc-10', 'pc-2', 'pc-1', 'pc-11', 'pc-silent'] });
  });
});

it('sorts by health what a health and a finding select', async () => {
  const f = await fixture();
  await addDevices(f.a.id, f.near.id, [
    { hostname: 'pc-0', status: { findings: ['sync_stale', 'source_local_clock'] } },
    { hostname: 'pc-1', status: {} },
  ]);
  await withDbAccessContext(f.orgContext, async () => {
    const read = (filters: FleetTimeFilters) =>
      hosts({ sort: 'health', includeDecommissioned: false, ...filters }, f.siteAuth);
    expect(await read({ health: 'healthy' })).toEqual({ total: 2, hosts: ['pc-2', 'pc-1'] });
    expect(await read({ finding: 'sync_stale' })).toEqual({ total: 2, hosts: ['pc-10', 'pc-0'] });
    expect(await read({ finding: 'sync_stale', sortDir: 'desc' })).toEqual({ total: 2, hosts: ['pc-0', 'pc-10'] });
    expect(await read({ finding: 'sync_stale', limit: 1, page: 2 })).toEqual({ total: 2, hosts: ['pc-0'] });
    expect(await read({ finding: 'sync_stale', health: 'critical' })).toEqual({ total: 1, hosts: ['pc-0'] });
    expect(await read({ finding: 'sync_stale', health: 'healthy' })).toEqual({ total: 0, hosts: [] });
  });
});

it('reads the view of a device once for the choice by finding, and again only for the page', async () => {
  const f = await fixture();
  // Only the view knows the health of a report whose status could not be read.
  await addDevices(f.b.id, f.other.id, ['x-1', 'x-2', 'x-3', 'x-4'].map((hostname) => ({ hostname, status: { unavailable: true } })));
  await addDevices(f.b.id, f.other.id, ['x-5', 'x-6'].map((hostname) => ({ hostname, status: { findings: ['sync_stale'] } })));
  await withDbAccessContext(f.context, async () => {
    const view = vi.mocked(getDeviceTimeStatusViews);
    for (const [finding, matches] of [['sync_stale', 2], ['source_local_clock', 0]] as const) {
      view.mockClear();
      const { total } = await hosts({ search: 'x-', sort: 'health', finding, limit: 1 }, f.auth);
      expect(total).toBe(matches);
      expect(view.mock.calls.flatMap(([ids]) => ids).length, finding).toBe(6 + Math.min(matches, 1));
    }
  });
});

it('counts the domains by the same rule as the rows, and takes no time source from a removed device', async () => {
  const f = await fixture();
  await withDbAccessContext(f.orgContext, async () => {
    for (const filters of [{}, { includeDecommissioned: false }, { includeDecommissioned: false, search: 'front' }]) {
      const { data } = await listFleetTimeDomains(filters, f.siteAuth);
      const counted = data.reduce((sum, row) => sum + row.devices, 0);
      expect(counted, JSON.stringify(filters)).toBe((await listFleetTimeStatus(filters, f.siteAuth)).total);
    }
    const source = async (filters: FleetTimeFilters) =>
      (await listFleetTimeDomains(filters, f.siteAuth)).data.find((row) => row.domainDns)?.pdc?.hostname;
    expect(await source({})).toBe('pc-old');
    expect(await source({ includeDecommissioned: false })).toBe('pc-3');
  });
});

it('exports the devices of the list in its order', async () => {
  const f = await fixture();
  await withDbAccessContext(f.orgContext, async () => {
    for (const sort of ['device', 'health'] as const) {
      const filters = { includeDecommissioned: false, search: 'pc-', sort, sortDir: 'desc' } as const;
      let csv = '';
      for await (const chunk of exportCurrentTimeCsv(filters, f.siteAuth)) csv += chunk;
      const exported = csv.trim().split('\r\n').slice(2).map((line) => JSON.parse(`[${line}]`)[1]);
      expect(exported).toEqual((await hosts(filters, f.siteAuth)).hosts);
    }
  });
});

it('exports the display name and marks a removed device, in both files and only inside the site limit', async () => {
  const f = await fixture();
  const day = new Date().toISOString().slice(0, 10);
  await withDbAccessContext(f.orgContext, async () => {
    const read = async (file: AsyncGenerator<string>) => {
      let csv = '';
      for await (const chunk of file) csv += chunk;
      const lines = csv.trim().split('\r\n').slice(2).map((line) => JSON.parse(`[${line}]`) as string[]);
      return lines.map((line) => [line[1], ...line.slice(-2)]);
    };
    const filters = { search: 'pc-', sort: 'device' } as const;
    const expected = [
      ['pc-2', 'Front desk 100%', 'false'],
      ['pc-3', '', 'false'],
      ['pc-10', '', 'false'],
      ['pc-old', '', 'true'],
      ['pc-silent', '', 'false'],
    ];
    expect(await read(exportCurrentTimeCsv(filters, f.siteAuth))).toEqual(expected);
    expect(await read(exportHistoryTimeCsv(filters, { from: day, to: day }, f.siteAuth))).toEqual(expected);
  });
});

it('orders devices that are the same in every column by their id, in both directions and over the pages', async () => {
  const f = await fixture();
  await addDevices(f.a.id, f.near.id, Array.from({ length: 6 }, () => ({ hostname: 'twin' })));
  await withDbAccessContext(f.orgContext, async () => {
    for (const sort of FLEET_TIME_SORT_KEYS)
      for (const sortDir of ['asc', 'desc'] as const) {
        const ids: string[] = [];
        for (let page = 1; page <= 6; page++) {
          const { data } = await listFleetTimeStatus({ search: 'twin', sort, sortDir, page, limit: 1 }, f.siteAuth);
          ids.push(...data.map((row) => row.deviceId));
        }
        expect(ids, `${sort} ${sortDir}`).toEqual([...new Set(ids)].sort());
        expect(ids).toHaveLength(6);
      }
  });
});

it('sorts a device with a blank display name by the hostname that stands for it', async () => {
  const f = await fixture();
  await addDevices(f.a.id, f.near.id, [{ hostname: 'pc-1', displayName: '  ' }]);
  await withDbAccessContext(f.orgContext, async () => {
    const read = (sort: 'device' | 'health') =>
      hosts({ search: 'pc-', includeDecommissioned: false, sort }, f.siteAuth);
    expect((await read('device')).hosts).toEqual(['pc-2', 'pc-1', 'pc-3', 'pc-10', 'pc-silent']);
  });
});

it('puts a role that is not known last in both directions', async () => {
  const f = await fixture();
  await addDevices(f.a.id, f.near.id, [{ hostname: 'pc-0', status: { role: 'unknown' } }]);
  await withDbAccessContext(f.orgContext, async () => {
    for (const sortDir of ['asc', 'desc'] as const)
      expect((await hosts({ search: 'pc-', includeDecommissioned: false, sort: 'role', sortDir }, f.siteAuth)).hosts.slice(-2))
        .toEqual(['pc-0', 'pc-silent']);
  });
});
