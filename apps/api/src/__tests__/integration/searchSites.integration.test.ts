/**
 * #14526 — GET /search (Cmd+K) returns sites by name, labelled with their
 * organization, against a real Postgres as the unprivileged app role. RLS on
 * `sites` is organization-axis only; the site allowlist is the app's gate, so
 * these cases exercise the allowlist and the empty allowlist end to end.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchSites.integration.test.ts
 */
import './setup';

import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { getAppDb, getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { organizationUsers, partnerUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import {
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

type Row = { id: string; type: string; title: string; orgId?: string | null; orgName?: string | null; href?: string };

async function siteResults(client: IntegrationTestClient, path: string): Promise<Row[]> {
  const res = await client.get(path);
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Row[] }).results.filter((r) => r.type === 'sites');
}

async function restrictToSites(client: IntegrationTestClient, siteIds: string[]) {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(eq(organizationUsers.userId, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
}

describe('GET /search — sites as results (#14526)', () => {
  it('runs as the unprivileged app role, so RLS sits under every assertion here', async () => {
    const [role] = await getAppDb().execute<{ current_user: string; rolbypassrls: boolean }>(
      sql`select current_user, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(role).toMatchObject({ current_user: 'breeze_app', rolbypassrls: false });
  });

  it('partner-2 sites never appear; partner-1 sites are labelled and link to the record', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const partnerId = client.env.partner.id;
    const orgA = client.env.organization.id;
    const orgB = (await createOrganization({ partnerId, name: 'Vega Corp' }))!.id;
    const siteA = (await createSite({ orgId: orgA, name: 'Harbor Branch' }))!;
    const siteB = (await createSite({ orgId: orgB, name: 'Harbor Branch East' }))!;

    const otherPartner = (await createPartner())!.id;
    const foreignOrg = (await createOrganization({ partnerId: otherPartner, name: 'Foreign Co' }))!.id;
    const foreignSite = (await createSite({ orgId: foreignOrg, name: 'Harbor Branch Foreign' }))!;

    const rows = await siteResults(client, '/search?q=harbor+branch');

    expect(rows.map((r) => r.id).sort()).toEqual([siteA.id, siteB.id].sort());
    expect(rows.map((r) => r.id)).not.toContain(foreignSite.id);
    expect(rows.map((r) => r.orgName)).not.toContain('Foreign Co');
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(siteA.id)).toEqual({
      type: 'sites',
      id: siteA.id,
      title: 'Harbor Branch',
      orgId: orgA,
      orgName: client.env.organization.name,
      href: `/settings/sites/${siteA.id}`,
    });
    expect(byId.get(siteB.id)).toMatchObject({ orgId: orgB, orgName: 'Vega Corp', href: `/settings/sites/${siteB.id}` });

    // Exact match first; the header's organization ranks first when given.
    expect(rows.map((r) => r.id)).toEqual([siteA.id, siteB.id]);
    const preferred = await siteResults(client, `/search?q=harbor+branch&preferOrgId=${orgB}`);
    expect(preferred.map((r) => r.id)).toEqual([siteB.id, siteA.id]);

    // "This customer only" narrows to one organization.
    const narrowed = await siteResults(client, `/search?q=harbor+branch&orgId=${orgA}`);
    expect(narrowed.map((r) => r.id)).toEqual([siteA.id]);

    // A foreign organization cannot be asked for.
    expect((await client.get(`/search?q=harbor&orgId=${foreignOrg}`)).status).toBe(403);
  });

  it('a partner user restricted to some organizations never finds the others\' sites', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const orgA = client.env.organization.id;
    const orgB = (await createOrganization({ partnerId: client.env.partner.id, name: 'Vega Corp' }))!.id;
    const siteA = (await createSite({ orgId: orgA, name: 'Maple Clinic' }))!;
    const siteB = (await createSite({ orgId: orgB, name: 'Maple Clinic Annex' }))!;

    expect((await siteResults(client, '/search?q=maple')).map((r) => r.id).sort()).toEqual([siteA.id, siteB.id].sort());

    await getTestDb()
      .update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [orgA] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    expect((await siteResults(client, '/search?q=maple')).map((r) => r.id)).toEqual([siteA.id]);
    expect((await client.get(`/search?q=maple&preferOrgId=${orgB}`)).status).toBe(403);
  });

  it('the hidden support organization sites do not appear', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const hiddenOrg = (await createOrganization({ partnerId: client.env.partner.id, type: 'quick_support' }))!.id;
    const hiddenSite = (await createSite({ orgId: hiddenOrg, name: 'Lantern Support Site' }))!;
    const visible = (await createSite({ orgId: client.env.organization.id, name: 'Lantern Main Site' }))!;

    const rows = await siteResults(client, '/search?q=lantern');

    expect(rows.map((r) => r.id)).toEqual([visible.id]);
    expect(rows.map((r) => r.id)).not.toContain(hiddenSite.id);
  });

  it('an organization user restricted to one of two sites finds only that one', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    const orgA = client.env.organization.id;
    const allowed = (await createSite({ orgId: orgA, name: 'Cedar Office North' }))!;
    const hidden = (await createSite({ orgId: orgA, name: 'Cedar Office South' }))!;

    // Unrestricted first: both sites of the organization appear.
    const before = await siteResults(client, '/search?q=cedar+office');
    expect(before.map((r) => r.id).sort()).toEqual([allowed.id, hidden.id].sort());

    await restrictToSites(client, [allowed.id]);

    const rows = await siteResults(client, '/search?q=cedar+office');
    expect(rows.map((r) => r.id)).toEqual([allowed.id]);
    // Ranking by the user's own organization does not widen the site axis.
    const preferred = await siteResults(client, `/search?q=cedar+office&preferOrgId=${orgA}`);
    expect(preferred.map((r) => r.id)).toEqual([allowed.id]);
  });

  it('an empty allowlist finds no sites', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    await createSite({ orgId: client.env.organization.id, name: 'Birch Depot' });

    await restrictToSites(client, []);

    expect(await siteResults(client, '/search?q=birch')).toEqual([]);
  });

  it('a caller without sites:read gets no site results and no error', async () => {
    const client = await createIntegrationTestClient(buildApp(), {
      scope: 'organization',
      rolePermissions: [{ resource: 'devices', action: 'read' }],
    });
    await createSite({ orgId: client.env.organization.id, name: 'Aspen Yard' });

    expect(await siteResults(client, '/search?q=aspen')).toEqual([]);
  });
});
