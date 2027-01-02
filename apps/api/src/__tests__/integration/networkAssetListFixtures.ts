/**
 * What the integration suites of `GET /network/assets` share (#15699): the app, the fixture of partners P and Q, and
 * the callers R1 to R7 of the plan, asked for rows and total. Each suite runs the callers with its own part of the
 * request (a search, a sort, a filter), because every part of the read has to keep to what a caller sees.
 */
import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { NetworkAssetListAnswer } from '@breeze/shared';
import { apiKeys, discoveredAssets, organizationUsers, partnerUsers, users } from '../../db/schema';
import { networkAssetsRoutes } from '../../routes/networkAssets';
import { clearPermissionCache } from '../../services/permissions';
import {
  createIntegrationTestClient,
  createOrganization,
  createSite,
  type IntegrationTestClient,
  type SetupTestEnvironmentOptions,
} from './db-utils';
import { getTestDb } from './setup';

export const networkAssetsApp = new Hono().route('/network/assets', networkAssetsRoutes);

export type AssetQuery = Record<string, string | number | boolean>;

export function ask(client: IntegrationTestClient, query: AssetQuery = {}): Promise<Response> {
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  return client.get(`/network/assets?${params}`);
}

export async function listOf(client: IntegrationTestClient, query: AssetQuery = {}): Promise<NetworkAssetListAnswer> {
  const res = await ask(client, query);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body as NetworkAssetListAnswer;
}

export async function refused(client: IntegrationTestClient, query: AssetQuery, status: number, error: string) {
  const res = await ask(client, query);
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

/** The rows of every page of a request, `limit` at a time; a page short of `limit` ends it. */
export async function allPages(client: IntegrationTestClient, query: AssetQuery, limit = 10) {
  const rows: NetworkAssetListAnswer['data'] = [];
  for (let page = 1; ; page++) {
    const answer = await listOf(client, { ...query, page, limit });
    rows.push(...answer.data);
    if (answer.data.length < limit) return { rows, total: answer.total };
  }
}

/**
 * Partner P with organizations A and B, two sites each; partner Q with organization C. Two assets on every site, all
 * with the manufacturer `Everywhere`, so that one search text matches every one of them.
 */
export async function callersFixture(options: SetupTestEnvironmentOptions) {
  const client = await createIntegrationTestClient(networkAssetsApp, {
    ...options, organizationOptions: { name: 'A' },
  });
  const { partner, organization: a, site: a1 } = client.env;
  const a2 = await createSite({ orgId: a.id, name: 'A2' });
  const b = await createOrganization({ partnerId: partner.id, name: 'B' });
  const b1 = await createSite({ orgId: b.id, name: 'B1' });
  const b2 = await createSite({ orgId: b.id, name: 'B2' });
  const other = await createIntegrationTestClient(networkAssetsApp, { scope: 'partner' });
  const c = other.env.organization;
  const c1 = other.env.site;

  const places = [
    ['A1', a.id, a1.id], ['A2', a.id, a2.id], ['B1', b.id, b1.id], ['B2', b.id, b2.id], ['C1', c.id, c1.id],
  ] as const;
  await getTestDb().insert(discoveredAssets).values(places.flatMap(([name, orgId, siteId], place) => [1, 2].map((n) => ({
    orgId, siteId, label: `${name}-${n}`, ipAddress: `10.40.${place}.${n}`, assetType: 'switch' as const,
    manufacturer: 'Everywhere',
  }))));
  return { client, other, a, b, c, a1, a2, b1, b2, c1 };
}

export async function limitToSites(client: IntegrationTestClient, siteIds: string[]) {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
}

const ORG_DENIED = 'Access to this organization denied';
const SITE_DENIED = 'Access to this site denied';

/** R1 to R7, each request with `extra` added. */
export function describeNetworkAssetCallers(title: string, extra: AssetQuery) {
  const sees = async (client: IntegrationTestClient, query: AssetQuery, places: string[]) => {
    const answer = await listOf(client, { ...extra, ...query });
    const expected = places.flatMap((place) => [`${place}-1`, `${place}-2`]).sort();
    expect(answer.data.map((row) => row.name).sort()).toEqual(expected);
    expect(answer.total).toBe(expected.length);
  };
  const denied = (client: IntegrationTestClient, query: AssetQuery, status: number, error: string) =>
    refused(client, { ...extra, ...query }, status, error);

  describe(`callers: ${title}`, () => {
    describe('a partner user', () => {
      let f: Awaited<ReturnType<typeof callersFixture>>;
      beforeEach(async () => { f = await callersFixture({ scope: 'partner' }); });

      it('sees all organizations, one, or one site', async () => {
        await sees(f.client, {}, ['A1', 'A2', 'B1', 'B2']);
        await sees(f.client, { orgId: f.b.id }, ['B1', 'B2']);
        await sees(f.client, { siteId: f.b1.id }, ['B1']);
        await sees(f.client, { orgId: f.a.id, siteId: f.b1.id }, []);
      });

      it('R1: is refused an organization of another partner and never sees its assets', async () => {
        await denied(f.client, { orgId: f.c.id }, 403, ORG_DENIED);
        await sees(f.client, { siteId: f.c1.id }, []);
        // Control: the other partner does see them.
        await sees(f.other, {}, ['C1']);
      });

      it('R2: with some organizations sees those only', async () => {
        await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.a.id] })
          .where(eq(partnerUsers.userId, f.client.env.user.id));
        await clearPermissionCache(f.client.env.user.id);
        await sees(f.client, {}, ['A1', 'A2']);
        await denied(f.client, { orgId: f.b.id }, 403, ORG_DENIED);
        await sees(f.client, { siteId: f.b1.id }, []);
      });
    });

    describe('an organization user', () => {
      let f: Awaited<ReturnType<typeof callersFixture>>;
      beforeEach(async () => { f = await callersFixture({ scope: 'organization' }); });

      it('R1: sees that organization and is refused another one', async () => {
        await sees(f.client, {}, ['A1', 'A2']);
        await denied(f.client, { orgId: f.b.id }, 403, ORG_DENIED);
      });

      it('R3: limited to one site sees that site, named or not, and is refused another one', async () => {
        await limitToSites(f.client, [f.a1.id]);
        await sees(f.client, {}, ['A1']);
        await sees(f.client, { siteId: f.a1.id }, ['A1']);
        await denied(f.client, { siteId: f.a2.id }, 403, SITE_DENIED);
      });

      it('R4: with an empty site list sees nothing', async () => {
        await limitToSites(f.client, []);
        await sees(f.client, {}, []);
      });

      it('R6: an API key that may read devices is no session', async () => {
        const key = `brz_${randomUUID()}`;
        await getTestDb().insert(apiKeys).values({
          orgId: f.a.id, createdBy: f.client.env.user.id, name: 'list', keyHash: createHash('sha256').update(key).digest('hex'),
          keyPrefix: key.slice(0, 12), scopes: ['devices:read'], status: 'active',
        });
        const params = new URLSearchParams(Object.entries(extra).map(([key, value]) => [key, String(value)]));
        const res = await networkAssetsApp.request(`/network/assets?${params}`, { headers: { 'X-API-Key': key } });
        expect(res.status).toBe(401);
      });
    });

    it('R5: a role without devices:read is refused', async () => {
      const { client } = await callersFixture({
        scope: 'organization', rolePermissions: [{ resource: 'organizations', action: 'read' }],
      });
      expect((await ask(client, extra)).status).toBe(403);
    });

    it('R7: a system caller must name an organization and then sees that one', async () => {
      const f = await callersFixture({ scope: 'system' });
      await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, f.client.env.user.id));
      await clearPermissionCache(f.client.env.user.id);
      await denied(f.client, {}, 400, 'orgId is required for system scope');
      await sees(f.client, { orgId: f.a.id }, ['A1', 'A2']);
    });
  });
}
