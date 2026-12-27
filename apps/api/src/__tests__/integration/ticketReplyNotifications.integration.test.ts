import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  organizationUsers, portalUsers, ticketComments, ticketOutbox, tickets, userNotifications,
} from '../../db/schema';
import { requesterReplyNotificationFromOutboxRow } from '../../jobs/ticketOutboxPublisher';
import { collectRequesterReplyNotifications } from '../../jobs/ticketRequesterReplyNotify';
import { portalRoutes } from '../../routes/portal';
import { ticketsRoutes } from '../../routes/tickets';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { requesterReplyDedupePrefix } from '../../services/requesterReplyNotifications';
import { createAccessToken } from '../../services/jwt';
import { hashPassword } from '../../services/password';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createRole, createSite, createUser,
  grantRolePermissions, setupTestEnvironment,
} from './db-utils';

// The portal reply's BullMQ enqueue is not part of what is tested here.
vi.mock('../../services/ticketEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/ticketEvents')>()),
  emitTicketEvent: vi.fn(async () => {}),
}));

const app = new Hono();
app.route('/tickets', ticketsRoutes);
app.route('/portal', portalRoutes);

async function seed() {
  const { partner, organization, user, role, token } = await setupTestEnvironment({
    scope: 'partner', rolePermissions: [{ resource: 'tickets', action: 'read' }],
  });
  const partnerId = partner.id;
  const orgId = organization.id;
  const colleague = await createUser({ partnerId, orgId: null });
  await assignUserToPartner(colleague.id, partnerId, role.id, 'all');

  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  await db.insert(tickets).values([a, b, c].map((id): typeof tickets.$inferInsert => ({
    id, orgId, partnerId, subject: 'Printer offline', source: 'assist', status: id === c ? 'closed' : 'new',
    ticketNumber: `REQ-${id.slice(0, 8)}`, internalNumber: uniqueInternalNumber(),
  })));
  await db.insert(ticketComments).values([
    { ticketId: a, content: 'Still offline', isPublic: true, channel: 'assist', authorRole: 'requester' },
    { ticketId: b, content: 'Please retry', isPublic: true, channel: 'console', authorRole: 'technician', userId: user.id },
    { ticketId: c, content: 'Fixed', isPublic: true, channel: 'assist', authorRole: 'requester' },
  ]);

  const reply = (ticketId: string, userId: string, outboxId: number): typeof userNotifications.$inferInsert => ({
    orgId, userId, type: 'ticket', title: 'A person replied', read: false,
    dedupeKey: `${requesterReplyDedupePrefix(ticketId)}ticket-outbox-${outboxId}:${userId}`,
  });
  await db.insert(userNotifications).values([
    reply(a, user.id, 1), reply(a, user.id, 2), reply(b, colleague.id, 1),
  ]);
  return { token, a, b, c, colleagueId: colleague.id };
}

it('lists waiting tickets and counts and marks only the caller’s unread replies', async () => {
  const { token, a, b, c, colleagueId } = await withSystemDbAccessContext(seed);
  const headers = { Authorization: `Bearer ${token}` };
  async function list(query = '') {
    const res = await app.request(`/tickets${query}`, { headers });
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: Array<{ id: string; unreadReplies: number }> };
    return new Map(data.map(row => [row.id, row.unreadReplies]));
  }

  expect(await list('?unreadReplies=true')).toEqual(new Map([[a, 2]]));
  expect(await list()).toEqual(new Map([[a, 2], [b, 0], [c, 0]]));
  expect(await list('?waitingForTechnician=true')).toEqual(new Map([[a, 2]]));

  const res = await app.request(`/tickets/${a}/reply-notifications/read`, { method: 'POST', headers });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ marked: 2 });
  const remaining = await withSystemDbAccessContext(() =>
    db.select({ read: userNotifications.read }).from(userNotifications).where(eq(userNotifications.userId, colleagueId)));
  expect(remaining).toEqual([{ read: false }]);
  expect(await list('?unreadReplies=true')).toEqual(new Map());
}, 120_000);

type Ticket = typeof tickets.$inferInsert;

/** Tickets and unread replies for the status matrix; every reply is the caller's unless `userId` says otherwise. */
async function matrixWorld() {
  const env = await setupTestEnvironment({
    scope: 'partner', rolePermissions: [{ resource: 'tickets', action: 'read' }],
  });
  const partnerId = env.partner.id;

  async function ticket(status: Ticket['status'], overrides: Partial<Ticket> = {}) {
    const id = randomUUID();
    await db.insert(tickets).values({
      id, orgId: env.organization.id, partnerId, subject: 'Printer offline', source: 'portal', status,
      ticketNumber: `REQ-${id.slice(0, 8)}`, internalNumber: uniqueInternalNumber(), ...overrides,
    });
    return id;
  }
  async function reply(ticketId: string, userId = env.user.id) {
    await db.insert(userNotifications).values({
      orgId: env.organization.id, userId, type: 'ticket', title: 'A person replied', read: false,
      dedupeKey: `${requesterReplyDedupePrefix(ticketId)}ticket-outbox-${randomUUID()}:${userId}`,
    });
  }
  async function replied(status: Ticket['status'], overrides: Partial<Ticket> = {}) {
    const id = await ticket(status, overrides);
    await reply(id);
    return id;
  }
  return { env, partnerId, ticket, reply, replied };
}

async function listAs(token: string, query: string) {
  const res = await app.request(`/tickets?${query}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status, query).toBe(200);
  const { data, pagination } = await res.json() as { data: Array<{ id: string; status: string }>; pagination: { total: number } };
  return { rows: data, ids: data.map((row) => row.id).sort(), total: pagination.total };
}

describe('unread replies on resolved and closed tickets', () => {
  it('statusGroup=open takes nothing away from unreadReplies=true, and every other combination is as it was', async () => {
    const w = await withSystemDbAccessContext(async () => {
      const world = await matrixWorld();
      const colleague = await createUser({ partnerId: world.partnerId, orgId: null });
      await assignUserToPartner(colleague.id, world.partnerId, world.env.role.id, 'all');
      const open = await world.replied('open');
      const resolved = await world.replied('resolved');
      const closed = await world.replied('closed');
      const quietOpen = await world.ticket('open');
      const quietResolved = await world.ticket('resolved');
      // Another person's unread reply is not the caller's.
      await world.reply(quietResolved, colleague.id);
      // The customer wrote last on both, so only the open one waits for a technician.
      await db.insert(ticketComments).values([open, resolved].map((ticketId): typeof ticketComments.$inferInsert => ({
        ticketId, content: 'Thanks', isPublic: true, channel: 'portal', authorRole: 'requester',
      })));
      return { token: world.env.token, open, resolved, closed, quietOpen, quietResolved };
    });
    const { open, resolved, closed, quietOpen, quietResolved } = w;

    const matrix: Array<[query: string, expected: string[]]> = [
      ['unreadReplies=true&statusGroup=open', [open, resolved, closed]],
      ['unreadReplies=true&statusGroup=closed', [resolved, closed]],
      ['unreadReplies=true', [open, resolved, closed]],
      ['unreadReplies=false&statusGroup=open', [quietOpen]],
      ['unreadReplies=false&statusGroup=closed', [quietResolved]],
      ['unreadReplies=false', [quietOpen, quietResolved]],
      ['statusGroup=open', [open, quietOpen]],
      ['statusGroup=closed', [resolved, closed, quietResolved]],
      ['', [open, resolved, closed, quietOpen, quietResolved]],
      ['unreadReplies=true&status=open', [open]],
      ['unreadReplies=true&status=open&statusGroup=open', [open]],
      ['unreadReplies=true&status=resolved&statusGroup=open', [resolved]],
      ['unreadReplies=true&waitingForTechnician=true&statusGroup=open', [open]],
      ['unreadReplies=true&waitingForTechnician=true', [open]],
    ];
    const actual: Record<string, { ids: string[]; total: number }> = {};
    for (const [query] of matrix) {
      const { ids, total } = await listAs(w.token, `${query}&limit=100`);
      actual[query] = { ids, total };
    }
    expect(actual).toEqual(Object.fromEntries(
      matrix.map(([query, expected]) => [query, { ids: [...expected].sort(), total: expected.length }]),
    ));

    // The pages count the added tickets too.
    const pages = await Promise.all([1, 2].map((page) => listAs(w.token, `unreadReplies=true&statusGroup=open&sort=newest&limit=2&page=${page}`)));
    expect(pages.map((page) => [page.rows.length, page.total])).toEqual([[2, 3], [1, 3]]);
    expect(pages.flatMap((page) => page.ids).sort()).toEqual([open, resolved, closed].sort());
  }, 120_000);

  it('keeps the assignee, deleted and merged conditions, and the ticket leaves once its thread is read', async () => {
    const w = await withSystemDbAccessContext(async () => {
      const world = await matrixWorld();
      const mine = await world.replied('resolved', { assignedTo: world.env.user.id });
      const unassigned = await world.replied('resolved');
      await world.replied('resolved', { assignedTo: world.env.user.id, deletedAt: new Date() });
      await world.replied('closed', { assignedTo: world.env.user.id, mergedIntoTicketId: mine, mergedAt: new Date() });
      return { token: world.env.token, mine, unassigned };
    });
    const query = 'unreadReplies=true&statusGroup=open';

    expect(await listAs(w.token, query)).toMatchObject({ ids: [w.mine, w.unassigned].sort(), total: 2 });
    expect(await listAs(w.token, `${query}&assignee=me`)).toMatchObject({ ids: [w.mine], total: 1 });
    expect(await listAs(w.token, `${query}&assignee=unassigned`)).toMatchObject({ ids: [w.unassigned], total: 1 });

    const read = await app.request(`/tickets/${w.mine}/reply-notifications/read`, {
      method: 'POST', headers: { Authorization: `Bearer ${w.token}` },
    });
    expect(read.status).toBe(200);
    expect(await listAs(w.token, query)).toMatchObject({ ids: [w.unassigned], total: 1 });
  }, 120_000);

  it('never adds a ticket of an organization or a site the caller may not see', async () => {
    const w = await withSystemDbAccessContext(async () => {
      const world = await matrixWorld();
      const { env, partnerId } = world;
      const orgId = env.organization.id;
      const hiddenSite = await createSite({ orgId });
      const otherOrg = await createOrganization({ partnerId });
      const [device, hiddenDevice] = [
        await createDevice({ orgId, siteId: env.site.id }), await createDevice({ orgId, siteId: hiddenSite.id }),
      ];

      const user = await createUser({ partnerId, orgId });
      const role = await createRole({ scope: 'organization', orgId });
      await grantRolePermissions(role.id, [{ resource: 'tickets', action: 'read' }]);
      await assignUserToOrganization(user.id, orgId, role.id);
      await db.update(organizationUsers).set({ siteIds: [env.site.id] }).where(eq(organizationUsers.userId, user.id));
      const token = await createAccessToken({
        sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization',
        mfa: false, aep: 1, mep: 1, sid: randomUUID(),
      });

      // The caller holds an unread reply on all three, so only the scope decides.
      const visible = await world.ticket('resolved', { deviceId: device.id });
      const otherSite = await world.ticket('resolved', { deviceId: hiddenDevice.id });
      const otherOrgTicket = await world.ticket('resolved', { orgId: otherOrg.id });
      for (const id of [visible, otherSite, otherOrgTicket]) {
        await world.reply(id, user.id);
        await world.reply(id);
      }
      return { token, partnerToken: env.token, visible, otherSite, otherOrgTicket };
    });
    const query = 'unreadReplies=true&statusGroup=open';

    expect(await listAs(w.token, query)).toMatchObject({ ids: [w.visible], total: 1 });
    // The same three all show to a caller who may see them.
    expect(await listAs(w.partnerToken, query))
      .toMatchObject({ ids: [w.visible, w.otherSite, w.otherOrgTicket].sort(), total: 3 });
  }, 120_000);

  it('a portal reply leaves the ticket resolved and puts it into the assigned technician\'s list', async () => {
    const password = 'PortalPass123!';
    const w = await withSystemDbAccessContext(async () => {
      const { env, ticket } = await matrixWorld();
      const orgId = env.organization.id;
      const email = `portal-reply-${randomUUID()}@example.test`;
      const [customer] = await db.insert(portalUsers).values({
        browserAccess: 'granted', orgId, email, name: 'Customer', passwordHash: await hashPassword(password), status: 'active',
      }).returning({ id: portalUsers.id });
      const ticketId = await ticket('resolved', { resolvedAt: new Date(), assignedTo: env.user.id, submittedBy: customer!.id });
      return { token: env.token, orgId, email, ticketId };
    });
    const query = 'statusGroup=open&assignee=me&unreadReplies=true';
    const status = () => withSystemDbAccessContext(() =>
      db.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, w.ticketId)));
    expect(await listAs(w.token, query)).toMatchObject({ rows: [], total: 0 });

    const post = (path: string, body: unknown, token?: string) => app.request(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const login = await post('/portal/auth/login', { email: w.email, password, orgId: w.orgId });
    expect(login.status).toBe(200);
    const { accessToken } = await login.json() as { accessToken: string };
    expect((await post(`/portal/tickets/${w.ticketId}/comments`, { content: 'Thanks, all good' }, accessToken)).status).toBe(201);
    expect(await status()).toEqual([{ status: 'resolved' }]);

    // The publisher queues this row for the notify worker, which runs the collector.
    await withSystemDbAccessContext(async () => {
      const rows = await db.select({
        id: ticketOutbox.id, org_id: ticketOutbox.orgId, ticket_id: ticketOutbox.ticketId,
        event_type: ticketOutbox.eventType, payload: ticketOutbox.payload,
      }).from(ticketOutbox).where(eq(ticketOutbox.ticketId, w.ticketId));
      const events = rows.map((row) => requesterReplyNotificationFromOutboxRow(row as Parameters<typeof requesterReplyNotificationFromOutboxRow>[0]));
      const event = events.find((e) => e?.type === 'ticket.requester_replied');
      if (event?.type !== 'ticket.requester_replied' || !event.eventId) throw new Error('the reply wrote no ticket.requester_replied row');
      await collectRequesterReplyNotifications({ ...event, eventId: event.eventId }, event.eventId);
    });

    expect(await listAs(w.token, query))
      .toMatchObject({ rows: [{ id: w.ticketId, status: 'resolved', unreadReplies: 1 }], total: 1 });
    expect(await status()).toEqual([{ status: 'resolved' }]);
  }, 120_000);
});
