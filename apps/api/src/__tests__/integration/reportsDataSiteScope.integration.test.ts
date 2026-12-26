/**
 * The device-based `GET /reports/data/*` routes over real Postgres (#14219):
 * each resolves the caller's site scope per organization.
 *
 * Every request goes through the real token, permission and authority lookups.
 * `/data/metrics` has the same cases in `reportsDataTopConsumers`, and
 * `/data/alerts-summary` in `report-site-scope`.
 */
import './setup';

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { devices, organizationUsers, partnerUsers } from '../../db/schema';
import { dataRoutes } from '../../routes/reports/data';
import { ingestSoftwareInventoryReport } from '../../services/softwareInventoryObservations';
import {
  createDevice,
  createIntegrationTestClient,
  createOrganization,
  createRole,
  createSite,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono();
app.route('/reports', dataRoutes);

type Body = { data: any; summary?: any; total?: number };

/**
 * `labels` names the devices an answer covers, from the part of the body that
 * carries them, after checking that every other part agrees.
 */
const ROUTES = [
  {
    path: 'device-inventory',
    labels: (body: Body): string[] => {
      const names = body.data.map((row: { hostname: string }) => row.hostname).sort();
      expect(body.total).toBe(names.length);
      return names;
    },
    empty: { data: [], total: 0 },
  },
  {
    path: 'software-inventory',
    labels: (body: Body): string[] => {
      const names = body.data.map((row: { deviceHostname: string }) => row.deviceHostname).sort();
      expect(body.data.map((row: { name: string }) => row.name).sort()).toEqual(names.map((n: string) => `app-${n}`));
      expect(body.summary.map((row: { name: string }) => row.name).sort()).toEqual(names.map((n: string) => `app-${n}`));
      expect(body.total).toBe(names.length);
      return names;
    },
    empty: { data: [], summary: [], total: 0 },
  },
  {
    path: 'compliance',
    // Counts only, so each device runs an agent version named after itself.
    labels: (body: Body): string[] => {
      const { overview, byOsType, agentVersions } = body.data;
      const names = agentVersions.map((row: { version: string }) => row.version).sort();
      expect(overview.totalDevices).toBe(names.length);
      // No seeded device checked in recently: all of them are stale.
      expect(overview.staleDevices).toBe(names.length);
      expect(byOsType).toEqual(names.length === 0 ? [] : [{ osType: 'windows', count: names.length }]);
      return names;
    },
    empty: { data: { overview: {}, byOsType: [], agentVersions: [], issues: [] } },
  },
] as const;

type Route = (typeof ROUTES)[number];
type Client = Awaited<ReturnType<typeof createIntegrationTestClient>>;

async function seedDevice(orgId: string, siteId: string, hostname: string) {
  const device = await createDevice({ orgId, siteId, hostname });
  await getTestDb().update(devices)
    .set({ agentVersion: hostname, lastSeenAt: new Date(Date.now() - 30 * 24 * 60 * 60_000) })
    .where(eq(devices.id, device.id));
  await ingestSoftwareInventoryReport({
    device: { id: device.id, orgId, agentVersion: hostname },
    report: { software: [{ name: `app-${hostname}`, version: '1' }] },
    receivedAt: new Date(),
  });
}

function reader(client: Client, route: Route) {
  const get = (query = '') => client.get(`/reports/data/${route.path}${query}`);
  const body = async (query = ''): Promise<Body> => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return (await res.json()) as Body;
  };
  return { get, body, read: async (query = '') => route.labels(await body(query)) };
}

/** Two sites in `limitedOrg`, one in `openOrg`, and a partner-scope caller of both. */
async function partnerFixture(route: Route) {
  const client = await createIntegrationTestClient(app, { scope: 'partner' });
  const limitedOrg = client.env.organization.id;
  const siteA = client.env.site.id;
  const siteB = (await createSite({ orgId: limitedOrg })).id;
  const openOrg = (await createOrganization({ partnerId: client.env.partner.id })).id;
  const openSite = (await createSite({ orgId: openOrg })).id;
  await seedDevice(limitedOrg, siteA, 'a');
  await seedDevice(limitedOrg, siteB, 'b');
  await seedDevice(openOrg, openSite, 'open');

  /** Give the caller a membership in `limitedOrg`, limited to `siteIds`. */
  const join = async (siteIds: string[] | null, granted = true) => {
    const role = await createRole({ scope: 'organization', orgId: limitedOrg });
    await grantRolePermissions(role.id, granted ? [{ resource: 'reports', action: 'export' }] : []);
    await getTestDb().insert(organizationUsers).values({
      userId: client.env.user.id, orgId: limitedOrg, roleId: role.id, siteIds,
    });
  };
  return { client, limitedOrg, openOrg, siteA, siteB, openSite, join, ...reader(client, route) };
}

describe.each(ROUTES)('GET /reports/data/$path site scope (#14219)', (route) => {
  it('partner scope: covers every site of every organization without an organization membership', async () => {
    const f = await partnerFixture(route);

    expect(await f.read()).toEqual(['a', 'b', 'open']);
    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual(['a', 'b']);
    expect(await f.read(`?siteId=${f.siteB}`)).toEqual(['b']);
  });

  it('partner scope: covers every site when the organization membership has no site list', async () => {
    const f = await partnerFixture(route);
    await f.join(null);

    expect(await f.read()).toEqual(['a', 'b', 'open']);
    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual(['a', 'b']);
  });

  it('partner scope: keeps to the membership\'s sites when the request names that organization', async () => {
    const f = await partnerFixture(route);
    await f.join([f.siteA]);

    expect(await f.read(`?orgId=${f.limitedOrg}`)).toEqual(['a']);
  });

  it('partner scope: keeps to the membership\'s sites in that organization only, across organizations', async () => {
    const f = await partnerFixture(route);
    await f.join([f.siteA]);

    expect(await f.read()).toEqual(['a', 'open']);
    expect(await f.read(`?orgId=${f.openOrg}`)).toEqual(['open']);
  });

  it('partner scope: refuses a site outside the membership, and answers for one inside it', async () => {
    const f = await partnerFixture(route);
    await f.join([f.siteA]);

    expect((await f.get(`?orgId=${f.limitedOrg}&siteId=${f.siteB}`)).status).toBe(403);
    expect(await f.read(`?orgId=${f.limitedOrg}&siteId=${f.siteA}`)).toEqual(['a']);
    expect(await f.read(`?siteId=${f.siteA}`)).toEqual(['a']);
    // Another organization is unrestricted, so the site id itself is not refused
    // for it; no device of that organization is in the site.
    expect(await f.read(`?siteId=${f.siteB}`)).toEqual([]);
  });

  it('partner scope: answers empty for an empty site list, and leaves that organization out of the rest', async () => {
    const f = await partnerFixture(route);
    await f.join([]);

    expect(await f.body(`?orgId=${f.limitedOrg}`)).toEqual(route.empty);
    expect(await f.read()).toEqual(['open']);

    // No organization left at all.
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.limitedOrg] });
    expect(await f.body()).toEqual(route.empty);
  });

  it('partner scope: leaves out an organization whose membership role does not grant report export', async () => {
    const f = await partnerFixture(route);
    await f.join([f.siteA], false);

    expect((await f.get(`?orgId=${f.limitedOrg}`)).status).toBe(403);
    expect(await f.read()).toEqual(['open']);
  });

  it('organization scope: follows the membership\'s site list: all sites, one site, none', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const orgId = client.env.organization.id;
    const siteId = client.env.site.id;
    const otherSite = (await createSite({ orgId })).id;
    const otherOrg = (await createOrganization({ partnerId: client.env.partner.id })).id;
    await seedDevice(orgId, siteId, 'a');
    await seedDevice(orgId, otherSite, 'b');
    await seedDevice(otherOrg, (await createSite({ orgId: otherOrg })).id, 'foreign');
    const { get, body, read } = reader(client, route);
    const { clearPermissionCache } = await import('../../services/permissions');
    const limitTo = async (siteIds: string[]) => {
      await getTestDb().update(organizationUsers).set({ siteIds });
      await clearPermissionCache(client.env.user.id);
    };

    expect(await read()).toEqual(['a', 'b']);
    expect(await read(`?orgId=${orgId}`)).toEqual(['a', 'b']);
    expect(await read(`?siteId=${otherSite}`)).toEqual(['b']);
    expect((await get(`?orgId=${otherOrg}`)).status).toBe(403);

    await limitTo([siteId]);
    expect(await read()).toEqual(['a']);
    expect(await read(`?siteId=${siteId}`)).toEqual(['a']);
    expect((await get(`?siteId=${otherSite}`)).status).toBe(403);

    await limitTo([]);
    expect(await body()).toEqual(route.empty);
  });
});
