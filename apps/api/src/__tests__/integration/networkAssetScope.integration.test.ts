/**
 * One rule for which network assets a caller sees (#15695): `resolveNetworkAssetScope` and
 * `networkAssetScopeCondition` behind the real auth middleware, permission resolver and request db context.
 *
 * The probe route below reads with the condition twice: on the request's own connection, and on the admin connection,
 * where row security does not apply. Both must give the same rows, so the condition is shown to hold by itself. The
 * assets are printers, so that `loadPrinterFleet`, which builds its own predicates, can be held to the same rows.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { count, eq } from 'drizzle-orm';
import { db } from '../../db';
import { discoveredAssets, organizationUsers, partnerUsers, users } from '../../db/schema';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { resolveNetworkAssetScope, networkAssetScopeCondition } from '../../services/networkAssetScope';
import { loadPrinterFleet } from '../../services/networkPrinterFleet';
import { clearPermissionCache, PERMISSIONS, type UserPermissions } from '../../services/permissions';
import {
  createIntegrationTestClient,
  createOrganization,
  createSite,
  type IntegrationTestClient,
  type SetupTestEnvironmentOptions,
} from './db-utils';
import { getTestDb } from './setup';

type Answer = {
  rows: string[]; total: number; unprotectedRows: string[]; printers: string[]; restrictedToNothing: boolean;
};

const app = new Hono<{ Variables: { auth: AuthContext; permissions: UserPermissions } }>();
app.use('*', authMiddleware);
app.get(
  '/assets',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const resolved = resolveNetworkAssetScope(c.get('auth'), c.get('permissions'), {
      orgId: c.req.query('orgId'), siteId: c.req.query('siteId'),
    });
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
    const where = networkAssetScopeCondition(resolved.scope);
    const label = { label: discoveredAssets.label };
    const rows = await db.select(label).from(discoveredAssets).where(where);
    const [total] = await db.select({ n: count() }).from(discoveredAssets).where(where);
    const unprotected = await getTestDb().select(label).from(discoveredAssets).where(where);
    const fleet = await loadPrinterFleet(resolved.scope);
    const names = (list: Array<{ label: string | null }>) => list.map((r) => r.label!).sort();
    const answer: Answer = {
      rows: names(rows), total: total!.n, unprotectedRows: names(unprotected),
      printers: fleet.printers.map((p) => p.name).sort(), restrictedToNothing: resolved.restrictedToNothing,
    };
    return c.json(answer);
  },
);

/** Partner P with organizations A and B, two sites each; partner Q with organization C. Two assets on every site. */
async function fixture(options: SetupTestEnvironmentOptions) {
  const client = await createIntegrationTestClient(app as unknown as Hono, options);
  const { partner, organization: a, site: a1 } = client.env;
  const a2 = await createSite({ orgId: a.id, name: 'A2' });
  const b = await createOrganization({ partnerId: partner.id, name: 'B' });
  const b1 = await createSite({ orgId: b.id, name: 'B1' });
  const b2 = await createSite({ orgId: b.id, name: 'B2' });
  const other = await createIntegrationTestClient(app as unknown as Hono, { scope: 'partner' });
  const c = other.env.organization;
  const c1 = other.env.site;

  const places = [
    ['A1', a.id, a1.id], ['A2', a.id, a2.id], ['B1', b.id, b1.id], ['B2', b.id, b2.id], ['C1', c.id, c1.id],
  ] as const;
  await getTestDb().insert(discoveredAssets).values(places.flatMap(([name, orgId, siteId], place) => [1, 2].map((n) => ({
    orgId, siteId, label: `${name}-${n}`, ipAddress: `10.40.${place}.${n}`, assetType: 'printer' as const,
  }))));
  return { client, other, a, b, c, a1, a2, b1, c1 };
}

async function expectRows(client: IntegrationTestClient, query: string, sitesSeen: string[]) {
  const res = await client.get(`/assets${query}`);
  expect(res.status).toBe(200);
  const answer = await res.json() as Answer;
  const expected = sitesSeen.flatMap((s) => [`${s}-1`, `${s}-2`]).sort();
  expect(answer.rows).toEqual(expected);
  expect(answer.total).toBe(expected.length);
  expect(answer.unprotectedRows).toEqual(expected);
  expect(answer.printers).toEqual(expected);
  return answer;
}

async function expectRefused(client: IntegrationTestClient, query: string, status: number, error: string) {
  const res = await client.get(`/assets${query}`);
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

const ORG_DENIED = 'Access to this organization denied';
const SITE_DENIED = 'Access to this site denied';

describe('network asset scope (real auth)', () => {
  describe('a partner user', () => {
    let f: Awaited<ReturnType<typeof fixture>>;
    beforeEach(async () => { f = await fixture({ scope: 'partner' }); });

    it('with the whole partner sees all of its organizations, one, or one site', async () => {
      await expectRows(f.client, '', ['A1', 'A2', 'B1', 'B2']);
      await expectRows(f.client, `?orgId=${f.b.id}`, ['B1', 'B2']);
      await expectRows(f.client, `?siteId=${f.b1.id}`, ['B1']);
      await expectRows(f.client, `?orgId=${f.a.id}&siteId=${f.a2.id}`, ['A2']);
    });

    it('R1: is refused an organization of another partner, and its site gives no rows', async () => {
      await expectRefused(f.client, `?orgId=${f.c.id}`, 403, ORG_DENIED);
      await expectRows(f.client, `?siteId=${f.c1.id}`, []);
      // Control: the other partner does see it.
      await expectRows(f.other, '', ['C1']);
    });

    it('a site of another organization than the named one gives no rows', async () => {
      await expectRows(f.client, `?orgId=${f.a.id}&siteId=${f.b1.id}`, []);
    });

    it('R2: with some organizations sees those only', async () => {
      await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.a.id] })
        .where(eq(partnerUsers.userId, f.client.env.user.id));
      await clearPermissionCache(f.client.env.user.id);
      await expectRows(f.client, '', ['A1', 'A2']);
      await expectRows(f.client, `?orgId=${f.a.id}`, ['A1', 'A2']);
      await expectRefused(f.client, `?orgId=${f.b.id}`, 403, ORG_DENIED);
      await expectRows(f.client, `?siteId=${f.b1.id}`, []);
    });

    it('without access to any organization sees nothing', async () => {
      await getTestDb().update(partnerUsers).set({ orgAccess: 'none' })
        .where(eq(partnerUsers.userId, f.client.env.user.id));
      await clearPermissionCache(f.client.env.user.id);
      await expectRows(f.client, '', []);
      await expectRefused(f.client, `?orgId=${f.a.id}`, 403, ORG_DENIED);
    });

    it('a malformed organization is a 400', async () => {
      await expectRefused(f.client, '?orgId=not-an-id', 400, 'Invalid orgId');
    });
  });

  describe('an organization user', () => {
    let f: Awaited<ReturnType<typeof fixture>>;
    beforeEach(async () => { f = await fixture({ scope: 'organization' }); });

    const limitTo = async (siteIds: string[]) => {
      await getTestDb().update(organizationUsers).set({ siteIds })
        .where(eq(organizationUsers.userId, f.client.env.user.id));
      await clearPermissionCache(f.client.env.user.id);
    };

    it('R1: sees that organization, and is refused another one', async () => {
      await expectRows(f.client, '', ['A1', 'A2']);
      await expectRows(f.client, `?orgId=${f.a.id}`, ['A1', 'A2']);
      await expectRefused(f.client, `?orgId=${f.b.id}`, 403, ORG_DENIED);
      await expectRows(f.client, `?siteId=${f.b1.id}`, []);
    });

    it('R3: limited to two sites of three sees both', async () => {
      const a3 = await createSite({ orgId: f.a.id, name: 'A3' });
      await getTestDb().insert(discoveredAssets).values({
        orgId: f.a.id, siteId: a3.id, label: 'A3-1', ipAddress: '10.40.9.1', assetType: 'printer',
      });
      await limitTo([f.a1.id, f.a2.id]);
      await expectRows(f.client, '', ['A1', 'A2']);
      await expectRows(f.client, `?siteId=${f.a2.id}`, ['A2']);
      await expectRefused(f.client, `?siteId=${a3.id}`, 403, SITE_DENIED);
    });

    it('R3: limited to one site sees that site, named or not, and is refused another one', async () => {
      await limitTo([f.a1.id]);
      const answer = await expectRows(f.client, '', ['A1']);
      expect(answer.restrictedToNothing).toBe(false);
      await expectRows(f.client, `?siteId=${f.a1.id}`, ['A1']);
      await expectRefused(f.client, `?siteId=${f.a2.id}`, 403, SITE_DENIED);
    });

    it('R4: with an empty site list sees nothing', async () => {
      await limitTo([]);
      const answer = await expectRows(f.client, '', []);
      expect(answer.restrictedToNothing).toBe(true);
      await expectRefused(f.client, `?siteId=${f.a1.id}`, 403, SITE_DENIED);
    });
  });

  it('R7: a system caller must name an organization, and then sees that one', async () => {
    const f = await fixture({ scope: 'system' });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, f.client.env.user.id));
    await clearPermissionCache(f.client.env.user.id);
    await expectRefused(f.client, '', 400, 'orgId is required for system scope');
    await expectRows(f.client, `?orgId=${f.a.id}`, ['A1', 'A2']);
    await expectRows(f.client, `?orgId=${f.a.id}&siteId=${f.b1.id}`, []);
  });
});
