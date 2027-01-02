import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, expect, it } from 'vitest';
import {
  discoveredAssets,
  networkBaselines,
  networkChangeEvents,
  organizationUsers,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { networkChangeRoutes } from '../../routes/networkChanges';

let env: Awaited<ReturnType<typeof setupTestEnvironment>>;
let list: () => Promise<Record<string, string | null>>;

beforeEach(async () => {
  const app = new Hono().route('/network/changes', networkChangeRoutes);
  env = await setupTestEnvironment();
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  list = async () => {
    const res = await app.request('/network/changes', { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: Array<{ hostname: string; assetId: string | null }> };
    return Object.fromEntries(data.map((row) => [row.hostname, row.assetId]));
  };
});

async function addChange(orgId: string, siteId: string, hostname: string, ipAddress: string, macAddress: string | null) {
  const db = getTestDb();
  const same = and(eq(networkBaselines.orgId, orgId), eq(networkBaselines.siteId, siteId));
  let [baseline] = await db.select().from(networkBaselines).where(same);
  if (!baseline) [baseline] = await db.insert(networkBaselines).values({ orgId, siteId, subnet: '192.0.2.0/24' }).returning();
  await db.insert(networkChangeEvents).values({
    orgId, siteId, baselineId: baseline!.id, eventType: 'device_changed', hostname, ipAddress, macAddress,
  });
}

async function addAsset(orgId: string, siteId: string, ipAddress: string, macAddress: string | null): Promise<string> {
  const [asset] = await getTestDb().insert(discoveredAssets).values({ orgId, siteId, ipAddress, macAddress }).returning();
  return asset!.id;
}

it('names the asset that has the address of the change now, in its own organization and site', async () => {
  const { organization: org, site } = env;
  const otherSite = await createSite({ orgId: org.id });
  const foreign = await createOrganization({ partnerId: env.partner.id });
  const foreignSite = await createSite({ orgId: foreign.id });

  const printer = await addAsset(org.id, site.id, '192.0.2.10', 'AA-BB-CC-00-00-10');
  const silent = await addAsset(org.id, site.id, '192.0.2.11', null);
  await addAsset(org.id, site.id, '192.0.2.12', 'aa:bb:cc:00:00:99');
  await addAsset(org.id, otherSite.id, '192.0.2.13', 'aa:bb:cc:00:00:13');
  await addAsset(foreign.id, foreignSite.id, '192.0.2.14', 'aa:bb:cc:00:00:14');

  await addChange(org.id, site.id, 'printer', '192.0.2.10', 'aa:bb:cc:00:00:10');
  await addChange(org.id, site.id, 'no mac on the asset', '192.0.2.11', 'aa:bb:cc:00:00:11');
  await addChange(org.id, site.id, 'no mac on the change', '192.0.2.10', null);
  await addChange(org.id, site.id, 'address taken over', '192.0.2.12', 'aa:bb:cc:00:00:12');
  await addChange(org.id, site.id, 'asset of another site', '192.0.2.13', 'aa:bb:cc:00:00:13');
  await addChange(org.id, site.id, 'asset of another organization', '192.0.2.14', 'aa:bb:cc:00:00:14');
  await addChange(org.id, site.id, 'no asset', '192.0.2.15', null);
  await addChange(foreign.id, foreignSite.id, 'foreign change', '192.0.2.14', 'aa:bb:cc:00:00:14');

  expect(await list()).toEqual({
    printer,
    'no mac on the asset': silent,
    'no mac on the change': printer,
    'address taken over': null,
    'asset of another site': null,
    'asset of another organization': null,
    'no asset': null,
  });
});

it('gives a person with a site limit the changes and assets of those sites only', async () => {
  const { organization: org, site } = env;
  const hidden = await createSite({ orgId: org.id });
  const seen = await addAsset(org.id, site.id, '192.0.2.10', null);
  await addAsset(org.id, hidden.id, '192.0.2.20', null);
  await addChange(org.id, site.id, 'seen', '192.0.2.10', null);
  await addChange(org.id, hidden.id, 'hidden', '192.0.2.20', null);
  await getTestDb().update(organizationUsers).set({ siteIds: [site.id] }).where(eq(organizationUsers.userId, env.user.id));

  expect(await list()).toEqual({ seen });
});
