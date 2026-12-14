/**
 * Printer supplies W02 (#13018, spec §7 and §9): GET /monitoring/printers and /monitoring/printers/usage through the
 * real auth middleware, permission resolver and request db context, on the breeze_app pool. Fixtures are written
 * through the admin connection.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { monitoringPrintersRoutes } from '../../routes/monitoringPrinters';
import {
  discoveredAssets,
  networkPrinterDailyReadings,
  networkPrinters,
  networkPrinterSupplies,
  organizationUsers,
  sites,
  snmpDevices,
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
});
