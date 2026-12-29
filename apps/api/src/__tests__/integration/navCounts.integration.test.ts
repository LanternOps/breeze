/**
 * `GET /nav/counts` puts a number beside Alerts and Tickets in the web menu. It
 * must say what those pages say to the same caller, so the cases about who sees
 * what compare it with `/alerts/summary` and `/tickets/stats` as well as with
 * the seeded rows. Runs as `breeze_app` under forced RLS with real JWTs.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { alertRoutes } from '../../routes/alerts';
import { navCountRoutes } from '../../routes/navCounts';
import { ticketsRoutes } from '../../routes/tickets';
import { alerts, organizationUsers, partnerUsers, tickets } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createDevice, createIntegrationTestClient, createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono()
  .route('/nav', navCountRoutes)
  .route('/alerts', alertRoutes)
  .route('/tickets', ticketsRoutes);
const runDb = it.runIf(!!process.env.DATABASE_URL);
const readAlerts = { resource: 'alerts', action: 'read' };
const readTickets = { resource: 'tickets', action: 'read' };

type Client = Awaited<ReturnType<typeof createIntegrationTestClient>>;
type AlertStatus = 'active' | 'acknowledged' | 'resolved' | 'suppressed' | 'dismissed';

const addAlerts = (orgId: string, deviceId: string, statuses: AlertStatus[]) =>
  getTestDb().insert(alerts).values(statuses.map((status) => ({
    orgId, deviceId, status, severity: 'high' as const, title: `nav ${status}`, message: 'nav counts',
  })));

const ticket = (partnerId: string, orgId: string, more: Partial<typeof tickets.$inferInsert>) => ({
  partnerId, orgId, ticketNumber: `NAV-${randomUUID().slice(0, 12)}`, subject: 'nav counts', source: 'manual' as const, ...more,
});

/**
 * Site A: 2 active alerts and 1 of each other status, 2 open tickets of the
 * caller. Site B: 1 active alert, 1 open ticket of the caller. No device: 1
 * open ticket of the caller. Beside them, tickets that must never count.
 */
async function seed(client: Client) {
  const { partner, organization: org, site: siteA, user } = client.env;
  const siteB = await createSite({ orgId: org.id });
  const deviceA = await createDevice({ orgId: org.id, siteId: siteA.id });
  const deviceB = await createDevice({ orgId: org.id, siteId: siteB.id });
  await addAlerts(org.id, deviceA.id, ['active', 'active', 'acknowledged', 'resolved', 'suppressed', 'dismissed']);
  await addAlerts(org.id, deviceB.id, ['active']);
  const mine = { assignedTo: user.id };
  const [target] = await getTestDb().insert(tickets).values([
    ticket(partner.id, org.id, { ...mine, status: 'new', deviceId: deviceA.id }),
    ticket(partner.id, org.id, { ...mine, status: 'on_hold', deviceId: deviceA.id }),
    ticket(partner.id, org.id, { ...mine, status: 'pending', deviceId: deviceB.id }),
    ticket(partner.id, org.id, { ...mine, status: 'open' }),
  ]).returning({ id: tickets.id });
  await getTestDb().insert(tickets).values([
    ticket(partner.id, org.id, { ...mine, status: 'resolved' }),
    ticket(partner.id, org.id, { ...mine, status: 'closed' }),
    ticket(partner.id, org.id, { ...mine, status: 'open', deletedAt: new Date() }),
    ticket(partner.id, org.id, { ...mine, status: 'open', mergedIntoTicketId: target!.id, mergedAt: new Date() }),
    ticket(partner.id, org.id, { status: 'open' }),
  ]);
  return { org, siteA, siteB };
}

async function counts(client: Client, query = '') {
  const response = await client.get(`/nav/counts${query}`);
  return { status: response.status, body: await response.json() as { alerts?: number; tickets?: number } };
}

/** What the two pages themselves say to this caller. */
async function pages(client: Client, query = '') {
  const summary = await (await client.get(`/alerts/summary${query}`)).json() as { byStatus: { active: number } };
  const stats = await (await client.get(`/tickets/stats${query}`)).json() as { data: { mine: number } };
  return { alerts: summary.byStatus.active, tickets: stats.data.mine };
}

async function limitToSites(client: Client, siteIds: string[]) {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, client.env.user.id));
  await clearPermissionCache(client.env.user.id);
}

describe('GET /nav/counts', () => {
  runDb('counts active alerts and the caller\'s own open tickets, and nothing of another partner', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    await seed(client);
    await seed(await createIntegrationTestClient(app, { scope: 'organization' }));

    const { status, body } = await counts(client);
    expect(status).toBe(200);
    expect(body).toEqual({ alerts: 3, tickets: 4 });
    expect(body).toEqual(await pages(client));
  });

  runDb('follows a site limit, down to a user with no site at all', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { org, siteA } = await seed(client);
    // An alert without a device: seen by the organization, not by a site-limited user.
    await getTestDb().insert(alerts).values({
      orgId: org.id, status: 'active', severity: 'high', title: 'nav no device', message: 'nav counts',
      ownerKind: 'backup_workload', ownerRef: `nav-${randomUUID()}`,
    });
    expect((await counts(client)).body).toEqual({ alerts: 4, tickets: 4 });
    expect(await pages(client)).toEqual({ alerts: 4, tickets: 4 });

    await limitToSites(client, [siteA.id]);
    expect((await counts(client)).body).toEqual({ alerts: 2, tickets: 3 });
    expect(await pages(client)).toEqual({ alerts: 2, tickets: 3 });

    await limitToSites(client, []);
    expect((await counts(client)).body).toEqual({ alerts: 0, tickets: 1 });
    expect(await pages(client)).toEqual({ alerts: 0, tickets: 1 });
  });

  runDb('adds up a partner\'s organizations, narrows to the one asked for, and refuses a foreign one', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const { org } = await seed(client);
    const second = await createOrganization({ partnerId: client.env.partner.id });
    const device = await createDevice({ orgId: second.id, siteId: (await createSite({ orgId: second.id })).id });
    await addAlerts(second.id, device.id, ['active']);
    await getTestDb().insert(tickets).values(ticket(client.env.partner.id, second.id, { assignedTo: client.env.user.id, status: 'open' }));
    const foreign = await createIntegrationTestClient(app, { scope: 'partner' });
    await seed(foreign);

    for (const [query, expected] of [
      ['', { alerts: 4, tickets: 5 }],
      [`?orgId=${org.id}`, { alerts: 3, tickets: 4 }],
      [`?orgId=${second.id}`, { alerts: 1, tickets: 1 }],
    ] as const) {
      expect((await counts(client, query)).body).toEqual(expected);
      expect(await pages(client, query)).toEqual(expected);
    }
    expect((await counts(client, `?orgId=${foreign.env.organization.id}`)).status).toBe(403);

    // The same user, allowed only the second organization.
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [second.id] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    expect((await counts(client)).body).toEqual({ alerts: 1, tickets: 1 });
    expect(await pages(client)).toEqual({ alerts: 1, tickets: 1 });
    expect((await counts(client, `?orgId=${org.id}`)).status).toBe(403);
  });

  runDb('gives a partner user without any organization zero, not everything', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    await seed(client);
    await getTestDb().update(partnerUsers).set({ orgAccess: 'none' }).where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);

    expect((await counts(client)).body).toEqual({ alerts: 0, tickets: 0 });
  });

  runDb.each([
    { may: 'alerts', rolePermissions: [readAlerts], expected: { alerts: 3 } },
    { may: 'tickets', rolePermissions: [readTickets], expected: { tickets: 4 } },
    { may: 'neither', rolePermissions: [], expected: {} },
  ])('leaves out what the caller may not read: $may', async ({ rolePermissions, expected }) => {
    const client = await createIntegrationTestClient(app, { scope: 'organization', rolePermissions });
    await seed(client);
    expect(await counts(client)).toEqual({ status: 200, body: expected });
  });

  runDb('stops counting at 100', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization: org, site } = client.env;
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    await addAlerts(org.id, device.id, Array.from({ length: 103 }, () => 'active' as const));
    expect((await counts(client)).body).toEqual({ alerts: 100, tickets: 0 });
  });

  runDb('needs a session', async () => {
    expect((await app.request('/nav/counts')).status).toBe(401);
  });
});
