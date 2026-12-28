/**
 * #12752 — GET /search (Cmd+K) returns tickets by number and subject, labelled
 * with their organization, against a real Postgres as the unprivileged app
 * role. RLS on `tickets` is organization-axis only; the site allowlist is the
 * app's gate, so these cases exercise it end to end, and compare the result
 * with what GET /tickets shows the same caller.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/searchTickets.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { getAppDb, getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { searchRoutes } from '../../routes/search';
import { ticketsRoutes } from '../../routes/tickets/tickets';
import { organizationUsers, partnerServicePrincipals, partnerUsers, ticketExternalRefs, tickets, ticketStatuses } from '../../db/schema';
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
  app.route('/tickets', ticketsRoutes);
  return app;
}

type Row = { id: string; type: string; title: string; description?: string; orgId?: string | null; orgName?: string | null; href?: string };

async function ticketResults(client: IntegrationTestClient, query: string): Promise<Row[]> {
  const res = await client.get(`/search?${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Row[] }).results.filter((r) => r.type === 'tickets');
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

/** The ids GET /tickets shows this caller for the same term. */
async function listIds(client: IntegrationTestClient, term: string): Promise<string[]> {
  const res = await client.get(`/tickets?limit=50&search=${encodeURIComponent(term)}`);
  expect(res.status).toBe(200);
  return ids(((await res.json()) as { data: Array<{ id: string }> }).data).sort();
}

async function createTicket(
  owner: { orgId: string; partnerId: string },
  subject: string,
  extra: Partial<typeof tickets.$inferInsert> = {},
): Promise<string> {
  const [row] = await getTestDb()
    .insert(tickets)
    .values({
      ...owner,
      subject,
      ticketNumber: randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase(),
      source: 'manual',
      ...extra,
    })
    .returning({ id: tickets.id });
  return row!.id;
}

async function restrictToSites(client: IntegrationTestClient, siteIds: string[]) {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(eq(organizationUsers.userId, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
}

async function createPrincipal(partnerId: string, userId: string): Promise<string> {
  const [row] = await getTestDb()
    .insert(partnerServicePrincipals)
    .values({ partnerId, name: `import-${randomUUID().slice(0, 8)}`, scopes: ['devices:read'], createdBy: userId, updatedBy: userId })
    .returning({ id: partnerServicePrincipals.id });
  return row!.id;
}

const ownerOf = (client: IntegrationTestClient) => ({
  orgId: client.env.organization.id,
  partnerId: client.env.partner.id,
});

describe('GET /search — tickets as results (#12752)', () => {
  it('runs as the unprivileged app role, so RLS sits under every assertion here', async () => {
    const [role] = await getAppDb().execute<{ current_user: string; rolbypassrls: boolean }>(
      sql`select current_user, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(role).toMatchObject({ current_user: 'breeze_app', rolbypassrls: false });
  });

  it('finds both organizations\' tickets, never another partner\'s, with label, status and link', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const orgB = (await createOrganization({ partnerId: owner.partnerId, name: 'Vega Corp' }))!.id;
    const [status] = await getTestDb()
      .insert(ticketStatuses)
      .values({ partnerId: owner.partnerId, name: 'Waiting on vendor', coreStatus: 'pending' })
      .returning({ id: ticketStatuses.id });
    const named = await createTicket(owner, 'Harbor printer jam', {
      internalNumber: 'T-2026-0001', status: 'pending', statusId: status!.id,
    });
    const plain = await createTicket({ ...owner, orgId: orgB }, 'Harbor printer offline', { internalNumber: 'T-2026-0002' });

    const otherPartner = (await createPartner())!.id;
    const foreignOrg = (await createOrganization({ partnerId: otherPartner, name: 'Foreign Co' }))!.id;
    const foreign = await createTicket({ orgId: foreignOrg, partnerId: otherPartner }, 'Harbor printer foreign');

    const rows = await ticketResults(client, 'q=harbor+printer');

    expect(ids(rows)).not.toContain(foreign);
    expect(ids(rows).sort()).toEqual([named, plain].sort());
    expect(ids(rows).sort()).toEqual(await listIds(client, 'harbor printer'));
    expect(rows.find((r) => r.id === named)).toEqual({
      type: 'tickets',
      id: named,
      orgId: owner.orgId,
      orgName: client.env.organization.name,
      title: 'T-2026-0001 · Harbor printer jam',
      description: 'Waiting on vendor',
      href: `/tickets/${named}`,
    });
    expect(rows.find((r) => r.id === plain)).toMatchObject({ orgName: 'Vega Corp', description: 'new' });

    // "This customer only" narrows; the header's organization only ranks first.
    expect(ids(await ticketResults(client, `q=harbor+printer&orgId=${orgB}`))).toEqual([plain]);
    expect(ids(await ticketResults(client, `q=harbor+printer&preferOrgId=${owner.orgId}`))).toEqual([named, plain]);
    expect(ids(await ticketResults(client, `q=harbor+printer&preferOrgId=${orgB}`))).toEqual([plain, named]);
    expect((await client.get(`/search?q=harbor&orgId=${foreignOrg}`)).status).toBe(403);
  });

  it('a partner user limited to some organizations finds only theirs', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const orgB = (await createOrganization({ partnerId: owner.partnerId }))!.id;
    const mine = await createTicket(owner, 'Maple outage');
    const other = await createTicket({ ...owner, orgId: orgB }, 'Maple outage annex');
    expect(ids(await ticketResults(client, 'q=maple')).sort()).toEqual([mine, other].sort());

    await getTestDb()
      .update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [owner.orgId] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    expect(ids(await ticketResults(client, 'q=maple'))).toEqual([mine]);
  });

  it('a site-limited organization user finds tickets of allowed sites and those with no device', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'organization' });
    const owner = ownerOf(client);
    const siteA = (await createSite({ orgId: owner.orgId, name: 'North' }))!.id;
    const siteB = (await createSite({ orgId: owner.orgId, name: 'South' }))!.id;
    const onA = await createTicket(owner, 'Cedar slow', { deviceId: (await createDevice({ orgId: owner.orgId, siteId: siteA })).id });
    const onB = await createTicket(owner, 'Cedar crash', { deviceId: (await createDevice({ orgId: owner.orgId, siteId: siteB })).id });
    const noDevice = await createTicket(owner, 'Cedar question');

    expect(ids(await ticketResults(client, 'q=cedar')).sort()).toEqual([onA, onB, noDevice].sort());

    await restrictToSites(client, [siteA]);
    const limited = ids(await ticketResults(client, 'q=cedar')).sort();
    expect(limited).toEqual([onA, noDevice].sort());
    expect(limited).toEqual(await listIds(client, 'cedar'));

    // An empty site list leaves only tickets with no device.
    await restrictToSites(client, []);
    expect(ids(await ticketResults(client, 'q=cedar'))).toEqual([noDevice]);
    expect(await listIds(client, 'cedar')).toEqual([noDevice]);
  });

  it('deleted and merged tickets are absent', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const live = await createTicket(owner, 'Birch backup');
    await createTicket(owner, 'Birch backup deleted', { deletedAt: new Date() });
    await createTicket(owner, 'Birch backup merged', { mergedIntoTicketId: live, mergedAt: new Date(), status: 'closed' });

    expect(ids(await ticketResults(client, 'q=birch'))).toEqual([live]);
  });

  it('matches by number, by #number, by the older code and by subject, best match first', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const exact = await createTicket(owner, 'Aspen login', {
      internalNumber: 'T-2026-0004', ticketNumber: 'QWERTY1234', updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    // Newer, but the number is only quoted in its subject.
    const quoting = await createTicket(owner, 'Follow-up to T-2026-0004', {
      internalNumber: 'T-2026-0005', updatedAt: new Date('2026-06-01T00:00:00Z'),
    });

    expect(ids(await ticketResults(client, 'q=T-2026-0004'))).toEqual([exact, quoting]);
    expect(ids(await ticketResults(client, `q=${encodeURIComponent('#t-2026-0004')}`))).toEqual([exact]);
    expect(ids(await ticketResults(client, 'q=qwerty1234'))).toEqual([exact]);
    expect(ids(await ticketResults(client, 'q=aspen'))).toEqual([exact]);
    // Equal rank: most recently updated first.
    expect(ids(await ticketResults(client, 'q=T-2026-000'))).toEqual([quoting, exact]);
  });

  it('finds an imported ticket by its whole source number, only within the caller\'s reach', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const imported = await createTicket(owner, 'Rowan imported');
    const otherPartner = (await createPartner())!.id;
    const foreignOrg = (await createOrganization({ partnerId: otherPartner }))!.id;
    const foreign = await createTicket({ orgId: foreignOrg, partnerId: otherPartner }, 'Rowan foreign');
    await getTestDb().insert(ticketExternalRefs).values([
      { ...owner, ticketId: imported, partnerServicePrincipalId: await createPrincipal(owner.partnerId, client.env.user.id), externalId: 'src-1', externalNumber: '#ZX41023' },
      { orgId: foreignOrg, partnerId: otherPartner, ticketId: foreign, partnerServicePrincipalId: await createPrincipal(otherPartner, client.env.user.id), externalId: 'src-1', externalNumber: '#ZX41023' },
    ]);

    expect(ids(await ticketResults(client, `q=${encodeURIComponent('#zx41023')}`))).toEqual([imported]);
    expect(await ticketResults(client, 'q=ZX4102')).toEqual([]);
  });

  it('a whole source number ranks first, ahead of five newer tickets that quote it', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const imported = await createTicket(owner, 'Old mail problem', { updatedAt: new Date('2020-01-01T00:00:00Z') });
    await getTestDb().insert(ticketExternalRefs).values({
      ...owner, ticketId: imported, partnerServicePrincipalId: await createPrincipal(owner.partnerId, client.env.user.id),
      externalId: 'src-41023', externalNumber: '41023',
    });
    const quoting: string[] = [];
    for (let day = 5; day >= 1; day--) {
      quoting.push(await createTicket(owner, `See old ticket 41023, part ${day}`, { updatedAt: new Date(`2026-06-0${day}T00:00:00Z`) }));
    }

    // Five rows, as the palette asks for: the imported ticket, then the newest four.
    expect(ids(await ticketResults(client, 'q=41023'))).toEqual([imported, ...quoting.slice(0, 4)]);
  });

  it('a subject keeps its leading # when ranked, the numbers do not', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const owner = ownerOf(client);
    const exact = await createTicket(owner, '#4 door', { updatedAt: new Date('2020-01-01T00:00:00Z') });
    const quoting = await createTicket(owner, 'Repaint the #4 door', { updatedAt: new Date('2026-06-01T00:00:00Z') });

    expect(ids(await ticketResults(client, `q=${encodeURIComponent('#4 door')}`))).toEqual([exact, quoting]);
  });

  it('a lone # is a valid search', async () => {
    const client = await createIntegrationTestClient(buildApp(), { scope: 'partner' });
    const hit = await createTicket(ownerOf(client), 'Bay #4 door');
    await createTicket(ownerOf(client), 'Bay 5 door');

    expect(ids(await ticketResults(client, `q=${encodeURIComponent('#')}`))).toEqual([hit]);
  });

  it('a caller without tickets:read gets no tickets and a 200', async () => {
    const client = await createIntegrationTestClient(buildApp(), {
      scope: 'organization',
      rolePermissions: [{ resource: 'devices', action: 'read' }],
    });
    await createTicket(ownerOf(client), 'Willow access');

    expect(await ticketResults(client, 'q=willow')).toEqual([]);
  });
});
