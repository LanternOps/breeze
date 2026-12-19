/**
 * #14527 — GET /search (Cmd+K) returns organizations by name, for callers who
 * can open the organization record, against a real Postgres as the
 * unprivileged app role, so RLS sits under the app-layer organization access.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchOrganizations.integration.test.ts
 */
import './setup';

import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { getAppDb, getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { organizations, partnerUsers, users } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import {
  createIntegrationTestClient,
  createOrganization,
  createPartner,
  type IntegrationTestClient,
} from './db-utils';

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/search', searchRoutes);
  return app;
}

type Row = { id: string; type: string; title: string; orgId?: string | null; orgName?: string | null; href?: string };

async function organizationResults(client: IntegrationTestClient, path: string): Promise<Row[]> {
  const res = await client.get(path);
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Row[] }).results.filter((r) => r.type === 'organizations');
}

describe('GET /search — organizations as results (#14527)', () => {
  it('runs as the unprivileged app role, so RLS sits under every assertion here', async () => {
    const [role] = await getAppDb().execute<{ current_user: string; rolbypassrls: boolean }>(
      sql`select current_user, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(role).toMatchObject({ current_user: 'breeze_app', rolbypassrls: false });
  });

  it("a second partner's organizations never appear; the partner's own link to the record", async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const partnerId = client.env.partner.id;
    const orgA = (await createOrganization({ partnerId, name: 'Harbor Dental' }))!.id;
    const orgB = (await createOrganization({ partnerId, name: 'Harbor Dental Group' }))!.id;
    const unmatched = (await createOrganization({ partnerId, name: 'Pine Street Bakery' }))!.id;

    const otherPartner = (await createPartner())!.id;
    const foreignOrg = (await createOrganization({ partnerId: otherPartner, name: 'Harbor Dental Foreign' }))!.id;

    const rows = await organizationResults(client, '/search?q=harbor+dental');

    expect(rows.map((r) => r.id).sort()).toEqual([orgA, orgB].sort());
    expect(rows.map((r) => r.id)).not.toContain(foreignOrg);
    // The name is the match: an accessible organization that does not match stays out.
    expect(rows.map((r) => r.id)).not.toContain(unmatched);
    // Exact match first, then name.
    expect(rows).toEqual([
      { type: 'organizations', id: orgA, title: 'Harbor Dental', href: `/organizations/${orgA}` },
      { type: 'organizations', id: orgB, title: 'Harbor Dental Group', href: `/organizations/${orgB}` },
    ]);

    // The header's organization ranks first when given.
    const preferred = await organizationResults(client, `/search?q=harbor+dental&preferOrgId=${orgB}`);
    expect(preferred.map((r) => r.id)).toEqual([orgB, orgA]);

    // "This customer only" narrows to that one organization.
    const narrowed = await organizationResults(client, `/search?q=harbor+dental&orgId=${orgB}`);
    expect(narrowed.map((r) => r.id)).toEqual([orgB]);
  });

  it('a partner user restricted to some organizations finds only those', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const partnerId = client.env.partner.id;
    const orgA = (await createOrganization({ partnerId, name: 'Maple Clinic' }))!.id;
    const orgB = (await createOrganization({ partnerId, name: 'Maple Clinic Annex' }))!.id;

    expect((await organizationResults(client, '/search?q=maple')).map((r) => r.id).sort()).toEqual([orgA, orgB].sort());

    await getTestDb()
      .update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [orgA] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    expect((await organizationResults(client, '/search?q=maple')).map((r) => r.id)).toEqual([orgA]);
  });

  it('an organization-scope user gets no organizations and no error', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    await getTestDb()
      .update(organizations)
      .set({ name: 'Cedar Accounting' })
      .where(eq(organizations.id, client.env.organization.id));

    expect(await organizationResults(client, '/search?q=cedar')).toEqual([]);
  });

  it('hidden and deleted organizations are left out', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const partnerId = client.env.partner.id;
    const visible = (await createOrganization({ partnerId, name: 'Lantern Visible' }))!.id;
    const hidden = (await createOrganization({ partnerId, name: 'Lantern Support', type: 'quick_support' }))!.id;
    const holding = (await createOrganization({ partnerId, name: 'Lantern Holding', type: 'unassigned_pool' }))!.id;
    const deleted = (await createOrganization({ partnerId, name: 'Lantern Deleted' }))!.id;
    await getTestDb().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, deleted));

    const rows = await organizationResults(client, '/search?q=lantern');

    expect(rows.map((r) => r.id)).toEqual([visible]);
    expect(rows.map((r) => r.id)).not.toContain(hidden);
    expect(rows.map((r) => r.id)).not.toContain(holding);
  });

  it('a partner caller without organizations:read gets no organizations and no error', async () => {
    const client = await createIntegrationTestClient(buildApp(), {
      scope: 'partner',
      rolePermissions: [{ resource: 'devices', action: 'read' }],
    });
    await createOrganization({ partnerId: client.env.partner.id, name: 'Aspen Logistics' });

    expect(await organizationResults(client, '/search?q=aspen')).toEqual([]);
  });

  it('a system caller finds organizations of every partner', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'system' });
    // A system-scope token is authorized off the live platform-admin flag.
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    const p1 = (await createPartner())!.id;
    const p2 = (await createPartner())!.id;
    const org1 = (await createOrganization({ partnerId: p1, name: 'Willow Partners One' }))!.id;
    const org2 = (await createOrganization({ partnerId: p2, name: 'Willow Partners Two' }))!.id;
    // System scope has no access list underneath: the hidden and deleted
    // conditions are all that keep these out.
    const hidden = (await createOrganization({ partnerId: p1, name: 'Willow Partners Support', type: 'quick_support' }))!.id;
    const deleted = (await createOrganization({ partnerId: p2, name: 'Willow Partners Gone' }))!.id;
    await getTestDb().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, deleted));

    const rows = await organizationResults(client, '/search?q=willow+partners');

    expect(rows.map((r) => r.id)).toEqual([org1, org2]);
    expect(rows.map((r) => r.id)).not.toContain(hidden);
    expect(rows.map((r) => r.id)).not.toContain(deleted);
  });
});
