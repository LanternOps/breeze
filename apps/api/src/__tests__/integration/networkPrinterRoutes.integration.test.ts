/**
 * Printer supplies W02 (#13018, spec §7 and §9): GET /monitoring/printers and /monitoring/printers/usage through the
 * real auth middleware, permission resolver and request db context, on the breeze_app pool. Fixtures are written
 * through the admin connection.
 */
import './setup';
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { monitoringPrintersRoutes } from '../../routes/monitoringPrinters';
import {
  apiKeys,
  discoveredAssets,
  networkPrinterDailyReadings,
  networkPrinters,
  networkPrinterSupplies,
  organizationUsers,
  partnerUsers,
  sites,
  snmpDevices,
  users,
} from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/monitoring', monitoringPrintersRoutes);

const DAY_MS = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
const USAGE = `from=${day(-29)}&to=${day(0)}`;

let ipSeq = 10;
/** A monitored printer with one supply and two page-count readings (one before the usage window, one inside it). */
async function seedPrinter(orgId: string, siteId: string, label: string) {
  const [asset] = await getTestDb().insert(discoveredAssets).values({
    orgId, siteId, label, ipAddress: `10.30.0.${ipSeq++}`, assetType: 'printer',
  }).returning({ id: discoveredAssets.id });
  const [enrollment] = await getTestDb().insert(snmpDevices).values({
    orgId, assetId: asset!.id, name: label, ipAddress: '10.30.0.1', snmpVersion: 'v2c',
    isActive: true, lastStatus: 'online', lastPolled: new Date(),
  }).returning({ id: snmpDevices.id });
  const snmpDeviceId = enrollment!.id;
  await getTestDb().insert(networkPrinters).values({
    snmpDeviceId, orgId, serialNumber: `SN-${label}`, lifeCount: 1300,
    firstReadingAt: new Date(Date.now() - 60 * DAY_MS), observedAt: new Date(),
  });
  await getTestDb().insert(networkPrinterSupplies).values({
    snmpDeviceId, orgId, supplyInstance: '1.1', supplyType: 3, description: 'Black Toner', colorant: 'black',
    level: 80, maxCapacity: 100, firstSeenAt: new Date(Date.now() - 60 * DAY_MS), observedAt: new Date(),
  });
  await getTestDb().insert(networkPrinterDailyReadings).values([
    { snmpDeviceId, orgId, readingDate: day(-31), lifeCount: 1000, serialNumber: `SN-${label}` },
    { snmpDeviceId, orgId, readingDate: day(-1), lifeCount: 1300, serialNumber: `SN-${label}` },
  ]);
  return asset!.id;
}

const fleetOf = async (res: Response) => {
  expect(res.status).toBe(200);
  return await res.json() as PrinterFleetResponse;
};
const usageOf = async (res: Response) => {
  expect(res.status).toBe(200);
  return await res.json() as PrinterUsageResponse;
};

describe('GET /monitoring/printers (real auth)', () => {
  it('an org user sees only their org', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site, partner } = client.env;
    const sibling = await createOrganization({ partnerId: partner.id });
    const siblingSite = await createSite({ orgId: sibling.id });
    await seedPrinter(organization.id, site.id, 'Mine');
    await seedPrinter(sibling.id, siblingSite.id, 'Sibling');

    const fleet = await fleetOf(await client.get('/monitoring/printers'));
    expect(fleet.printers.map((p) => p.name)).toEqual(['Mine']);
    const usage = await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}`));
    expect(usage.orgs.map((o) => o.orgId)).toEqual([organization.id]);

    // Naming the sibling org is refused, not answered with its data.
    expect((await client.get(`/monitoring/printers?orgId=${sibling.id}`)).status).toBe(403);
  });

  it('a partner user with no org selected sees both orgs with org names', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', organizationOptions: { name: 'Acme' } });
    const { organization, site, partner } = client.env;
    const birch = await createOrganization({ partnerId: partner.id, name: 'Birch' });
    const birchSite = await createSite({ orgId: birch.id });
    await seedPrinter(organization.id, site.id, 'Acme Laser');
    await seedPrinter(birch.id, birchSite.id, 'Birch Laser');

    const body = await fleetOf(await client.get('/monitoring/printers'));
    expect(new Set(body.printers.map((p) => p.orgName))).toEqual(new Set(['Acme', 'Birch']));
    expect(body.summary.monitored).toBe(2);

    const usage = await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}`));
    expect(usage.orgs.map((o) => o.orgName)).toEqual(['Acme', 'Birch']);
    expect(usage.orgs.map((o) => o.totalPages)).toEqual([300, 300]);

    const narrowed = await fleetOf(await client.get(`/monitoring/printers?orgId=${birch.id}`));
    expect(narrowed.printers.map((p) => p.name)).toEqual(['Birch Laser']);
  });

  it('a foreign partner sees nothing', async () => {
    const owner = await createIntegrationTestClient(app, { scope: 'partner' });
    await seedPrinter(owner.env.organization.id, owner.env.site.id, 'Owned');
    const foreign = await createIntegrationTestClient(app, { scope: 'partner' });

    const body = await fleetOf(await foreign.get('/monitoring/printers'));
    expect(body.printers).toEqual([]);
    const usage = await usageOf(await foreign.get(`/monitoring/printers/usage?${USAGE}`));
    expect(usage.orgs).toEqual([]);
    // Control: the owner does see it, so the empty answer above is the boundary, not a broken read.
    expect((await fleetOf(await owner.get('/monitoring/printers'))).printers.map((p) => p.name)).toEqual(['Owned']);
  });

  it('a site-restricted user sees only their sites on both endpoints without sending siteId', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site, user } = client.env;
    await getTestDb().update(sites).set({ name: 'HQ' }).where(eq(sites.id, site.id));
    const mySiteId = site.id;
    const otherSite = await createSite({ orgId: organization.id, name: 'Annex' });
    await seedPrinter(organization.id, mySiteId, 'HQ Laser');
    await seedPrinter(organization.id, otherSite.id, 'Annex Laser');
    await getTestDb().update(organizationUsers).set({ siteIds: [mySiteId] }).where(eq(organizationUsers.userId, user.id));
    await clearPermissionCache(user.id);

    const fleet = await fleetOf(await client.get('/monitoring/printers'));
    const usage = await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}`));
    expect(new Set(fleet.printers.map((p) => p.siteId))).toEqual(new Set([mySiteId]));
    const usageRows = usage.orgs.flatMap((o) => o.printers);
    expect(usageRows.length).toBeGreaterThan(0);
    expect(usageRows.every((r) => r.siteName === 'HQ')).toBe(true);

    // An explicit request for the other site is refused.
    expect((await client.get(`/monitoring/printers?siteId=${otherSite.id}`)).status).toBe(403);
  });

  it('returns 401 without a token', async () => {
    expect((await app.request('/monitoring/printers')).status).toBe(401);
    expect((await app.request(`/monitoring/printers/usage?${USAGE}`)).status).toBe(401);
  });

  it('returns 401 with only an API key', async () => {
    // A live key with the scope, on the organization that a session would read.
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const rawKey = `brz_${randomBytes(32).toString('hex')}`;
    await getTestDb().insert(apiKeys).values({
      orgId: env.organization.id, createdBy: env.user.id, name: 'reader', status: 'active', scopes: ['devices:read'],
      keyHash: createHash('sha256').update(rawKey).digest('hex'), keyPrefix: rawKey.slice(0, 12),
    });
    const init = { headers: { 'X-API-Key': rawKey } };
    expect((await app.request('/monitoring/printers', init)).status).toBe(401);
    expect((await app.request(`/monitoring/printers/usage?${USAGE}`, init)).status).toBe(401);
  });

  it('returns 403 to a role without devices:read', async () => {
    const client = await createIntegrationTestClient(app, {
      scope: 'organization', rolePermissions: [{ resource: 'organizations', action: 'read' }],
    });
    expect((await client.get('/monitoring/printers')).status).toBe(403);
    expect((await client.get(`/monitoring/printers/usage?${USAGE}`)).status).toBe(403);
  });

  it('a partner user with some organizations sees those only and is refused another one', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const { organization, site, partner, user } = client.env;
    const other = await createOrganization({ partnerId: partner.id });
    const otherSite = await createSite({ orgId: other.id });
    await seedPrinter(organization.id, site.id, 'Selected');
    await seedPrinter(other.id, otherSite.id, 'Not selected');
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [organization.id] })
      .where(eq(partnerUsers.userId, user.id));
    await clearPermissionCache(user.id);

    const fleet = await fleetOf(await client.get('/monitoring/printers'));
    expect(fleet.printers.map((p) => p.name)).toEqual(['Selected']);
    expect(fleet.summary.monitored).toBe(1);
    const usage = await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}`));
    expect(usage.orgs.map((o) => o.orgId)).toEqual([organization.id]);
    expect((await client.get(`/monitoring/printers?orgId=${other.id}`)).status).toBe(403);
    expect((await client.get(`/monitoring/printers/usage?${USAGE}&orgId=${other.id}`)).status).toBe(403);
  });

  it('a user with an empty site list gets an empty answer on both endpoints', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site, user } = client.env;
    await seedPrinter(organization.id, site.id, 'Hidden');
    // Control: the printer is there before the limit is set.
    expect((await fleetOf(await client.get('/monitoring/printers'))).printers).toHaveLength(1);
    await getTestDb().update(organizationUsers).set({ siteIds: [] }).where(eq(organizationUsers.userId, user.id));
    await clearPermissionCache(user.id);

    const fleet = await fleetOf(await client.get('/monitoring/printers'));
    expect(fleet.printers).toEqual([]);
    expect(fleet.summary).toEqual({
      monitored: 0, low: 0, critical: 0, runsOutSoon: 0, notReporting: 0, notMonitored: 0,
    });
    expect((await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}`))).orgs).toEqual([]);
  });

  it('a system caller must name an organization and then sees that one', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'system' });
    const { organization, site, partner, user } = client.env;
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
    await clearPermissionCache(user.id);
    const other = await createOrganization({ partnerId: partner.id });
    const otherSite = await createSite({ orgId: other.id });
    await seedPrinter(organization.id, site.id, 'Named');
    await seedPrinter(other.id, otherSite.id, 'Not named');

    expect((await client.get('/monitoring/printers')).status).toBe(400);
    expect((await client.get(`/monitoring/printers/usage?${USAGE}`)).status).toBe(400);
    const fleet = await fleetOf(await client.get(`/monitoring/printers?orgId=${organization.id}`));
    expect(fleet.printers.map((p) => p.name)).toEqual(['Named']);
    const usage = await usageOf(await client.get(`/monitoring/printers/usage?${USAGE}&orgId=${organization.id}`));
    expect(usage.orgs.map((o) => o.orgId)).toEqual([organization.id]);
  });
});
