/**
 * GET /search?deviceFields=identifiers finds devices by serial number, IP
 * address and MAC address, against a real Postgres as the unprivileged app
 * role: organization, site limit, order and limit together.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchDeviceIdentifiers.integration.test.ts
 */
import './setup';

import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { deviceHardware, deviceNetwork, devices, organizationUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import {
  createDevice,
  createIntegrationTestClient,
  createOrganization,
  createPartner,
  createSite,
  type IntegrationTestClient,
} from './db-utils';

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/search', searchRoutes);
  return app;
}

type Row = { id: string; type: string; title: string; description?: string; match?: { field: string; value: string } };

async function find(client: IntegrationTestClient, q: string, extra = '&deviceFields=identifiers'): Promise<Row[]> {
  const res = await client.get(`/search?q=${encodeURIComponent(q)}${extra}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Row[] }).results.filter((r) => r.type === 'devices');
}
const ids = (rows: Row[]) => rows.map((r) => r.id);

async function seed(
  at: { orgId: string; siteId: string },
  hostname: string,
  facts: { serial?: string; ip?: string; mac?: string; wan?: string } = {},
): Promise<string> {
  const { id } = await createDevice({ ...at, hostname });
  const db = getTestDb();
  if (facts.serial) await db.insert(deviceHardware).values({ deviceId: id, orgId: at.orgId, serialNumber: facts.serial });
  if (facts.ip || facts.mac) {
    await db.insert(deviceNetwork).values({
      deviceId: id, orgId: at.orgId, interfaceName: 'eth0', ipAddress: facts.ip ?? null, macAddress: facts.mac ?? null,
    });
  }
  if (facts.wan) await db.update(devices).set({ lastSeenIp: facts.wan }).where(eq(devices.id, id));
  return id;
}

describe('GET /search: devices by serial number and address', () => {
  it('finds a device by its serial number, address and MAC, and says which one matched', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    const id = await seed(at, 'reception', { serial: ' C02xK1ABJG5H ', ip: '10.20.30.41', mac: '0a:1A:2b:3c:4d:5e', wan: '203.0.113.9' });
    await seed(at, 'warehouse', { serial: 'ZZ-C02XK1AB', ip: '10.99.1.2', mac: '10:01:a2:b3:c4:d5' });

    const serial = { field: 'serialNumber', value: 'C02xK1ABJG5H' };
    for (const typed of ['C02XK1ABJG5H', 'c02x']) {
      const rows = await find(client, typed);
      expect(ids(rows)).toEqual([id]);
      expect(rows[0]?.match).toEqual(serial);
    }
    // The end of a serial number is not its beginning; three characters are too few.
    expect(await find(client, 'JG5H')).toEqual([]);
    expect(await find(client, 'C02')).toEqual([]);

    for (const typed of ['10.20.30.41', '20.30.', '10.20.3', '10.20.30.4']) {
      const rows = await find(client, typed);
      expect(ids(rows)).toEqual([id]);
      expect(rows[0]?.match).toEqual({ field: 'ipAddress', value: '10.20.30.41' });
    }
    expect((await find(client, '203.0.113.9'))[0]).toMatchObject({ id, match: { field: 'ipAddress', value: '203.0.113.9' } });

    for (const typed of ['0a:1a:2b:3c:4d:5e', '0A-1A-2B-3C-4D-5E', '0a1a.2b3c.4d5e', '0A1A2B3C4D5E', '0a1a-2b3c-4d5e', '1a-2b-3c', 'a:2b:3c']) {
      const rows = await find(client, typed);
      // warehouse carries the digits 1a2b3c across its bytes: not the same address.
      expect(ids(rows), typed).toEqual([id]);
      expect(rows[0]?.match).toEqual({ field: 'macAddress', value: '0a:1A:2b:3c:4d:5e' });
    }
  });

  it('takes a percent sign and an underscore as text', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    await seed(at, 'reception', { serial: 'ABCDEF' });
    for (const typed of ['%%%%', '____', 'AB__', 'ABC_', 'ABC%', '\\\\\\\\']) expect(await find(client, typed)).toEqual([]);
  });

  it('answers as before without the parameter', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    await seed(at, 'reception', { serial: 'C02XK1AB', ip: '10.20.30.41' });
    const named = await seed(at, 'c02x-lab');

    expect(await find(client, '10.20.30.41', '')).toEqual([]);
    const rows = await find(client, 'c02x', '');
    expect(ids(rows)).toEqual([named]);
    expect(rows[0]).not.toHaveProperty('match');
    expect(await find(client, 'c02x', '&deviceFields=name')).toEqual(rows);
  });

  it('keeps organization, site limit, order and limit together', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    const orgId = client.env.organization.id;
    const own = { orgId, siteId: client.env.site.id };
    const otherSite = { orgId, siteId: (await createSite({ orgId, name: 'Annex' }))!.id };
    const foreignOrg = (await createOrganization({ partnerId: (await createPartner())!.id }))!.id;
    const foreign = { orgId: foreignOrg, siteId: (await createSite({ orgId: foreignOrg }))!.id };

    const late = await seed(own, 'zeta', { serial: 'SN77-2' });
    const early = await seed(own, 'alpha', { serial: 'SN77-3' });
    const whole = await seed(own, 'omega', { serial: 'SN77' });
    const named = await seed(own, 'old-sn77', { serial: 'SN77-4' });
    const annex = await seed(otherSite, 'aaa', { serial: 'SN77-5', ip: '10.1.1.1', mac: '02:00:00:00:00:01' });
    await seed(foreign, 'aab', { serial: 'SN77', ip: '10.1.1.1', mac: '02:00:00:00:00:01' });

    // The name as without the parameter, then the whole number, then the beginnings by name.
    expect(ids(await find(client, 'sn77'))).toEqual([named, whole, annex, early, late]);
    expect(ids(await find(client, '10.1.1.1'))).toEqual([annex]);

    await getTestDb()
      .update(organizationUsers)
      .set({ siteIds: [own.siteId] })
      .where(eq(organizationUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    expect(ids(await find(client, 'sn77'))).toEqual([named, whole, early, late]);
    // Names and numbers each have the limit of a category, cut the same way every time.
    const cut = ids(await find(client, 'sn77', '&deviceFields=identifiers&limit=8'));
    expect(cut).toEqual([named, whole, early]);
    expect(ids(await find(client, 'sn77', '&deviceFields=identifiers&limit=8'))).toEqual(cut);
    for (const typed of ['10.1.1.1', '02-00-00-00-00-01']) expect(await find(client, typed)).toEqual([]);
    expect((await client.get(`/search?q=sn77&deviceFields=identifiers&orgId=${foreignOrg}`)).status).toBe(403);
  });

  it('finds a device by a part of its address also when as many devices as fit are found by name', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const orgId = client.env.organization.id;
    const siteId = (await createSite({ orgId }))!.id;
    const db = getTestDb();
    const named: string[] = [];
    for (const n of [1, 2, 3]) named.push((await createDevice({ orgId, siteId, hostname: `pc-5cd012-${n}` }))!.id);
    const byMac = (await createDevice({ orgId, siteId, hostname: 'reception' }))!.id;
    await db.insert(deviceNetwork).values({ deviceId: byMac, orgId, interfaceName: 'eth0', macAddress: '5c:d0:12:00:00:01' });

    const cut = await find(client, '5cd012', '&deviceFields=identifiers&limit=8');
    expect(ids(cut)).toEqual([named[0], named[1], byMac]);
    expect(cut[2]!.match).toEqual({ field: 'macAddress', value: '5c:d0:12:00:00:01' });
    // Without the parameter the names are cut as before.
    expect(ids(await find(client, '5cd012', '&limit=8'))).toEqual([named[0], named[1]]);
  });

  it('lists the organization selected in the header first, also when the limit cuts', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    const orgB = (await createOrganization({ partnerId: client.env.partner.id }))!.id;
    const other = { orgId: orgB, siteId: (await createSite({ orgId: orgB }))!.id };
    const first = await seed(at, 'alpha', { serial: 'SN88-1' });
    const second = await seed(at, 'beta', { serial: 'SN88-2' });
    const preferred = await seed(other, 'omega', { serial: 'SN88-3' });

    expect(ids(await find(client, 'sn88'))).toEqual([first, second, preferred]);
    const cut = '&deviceFields=identifiers&limit=8';
    expect(ids(await find(client, 'sn88', cut))).toEqual([first, second]);
    expect(ids(await find(client, 'sn88', `${cut}&preferOrgId=${orgB}`))).toEqual([preferred, first]);
  });

  it("keeps another organization's device with exactly the typed name, whatever the preferred one matches", async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    const orgB = (await createOrganization({ partnerId: client.env.partner.id }))!.id;
    const exact = await seed(at, 'sn99');
    const preferred = await seed({ orgId: orgB, siteId: (await createSite({ orgId: orgB }))!.id }, 'omega', { serial: 'SN99-3' });

    const extra = `&limit=4&preferOrgId=${orgB}`;
    expect(ids(await find(client, 'sn99', extra))).toEqual([exact]);
    expect(ids(await find(client, 'sn99', `${extra}&deviceFields=identifiers`))).toEqual([exact, preferred]);
  });

  it('finds an address that reads as IPv6 and as MAC in both, and a part of a MAC with dots', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    const v6 = await seed(at, 'alpha', { ip: '2001:ABCD:1234::1' });
    const mac = await seed(at, 'beta', { mac: '20:01:ab:cd:12:34' });
    const pairs = await seed(at, 'gamma', { ip: '20:1:ab:cd:12:34:0:1', mac: '00:1a:2b:3c:4d:5e' });
    const whole = await seed(at, 'delta', { ip: '20:01:ab:cd:12:34::7' });

    const both = await find(client, '2001:abcd:1234');
    expect(ids(both)).toEqual([mac, v6]);
    expect(both.map((r) => r.match?.field)).toEqual(['macAddress', 'ipAddress']);
    expect(ids(await find(client, '20:01:AB:cd:12:34'))).toEqual([mac, whole]);
    for (const typed of ['00.1a.2b', '1A.2B.3C.4D']) expect(ids(await find(client, typed)), typed).toEqual([pairs]);
  });

  it('answers 400 for a NUL character', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    expect((await client.get('/search?q=pc%007')).status).toBe(400);
  });

  it('a device with several matching addresses appears once, with the whole match first', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const at = { orgId: client.env.organization.id, siteId: client.env.site.id };
    const id = await seed(at, 'router-pc', { ip: '10.0.0.11' });
    await getTestDb().insert(deviceNetwork).values([
      { deviceId: id, orgId: at.orgId, interfaceName: 'eth1', ipAddress: '10.0.0.1' },
      { deviceId: id, orgId: at.orgId, interfaceName: 'eth2', ipAddress: '10.0.0.12' },
    ]);
    const rows = await find(client, '10.0.0.1');
    expect(ids(rows)).toEqual([id]);
    expect(rows[0]?.match).toEqual({ field: 'ipAddress', value: '10.0.0.1' });
  });
});
