import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { ticketComments, tickets, userNotifications } from '../../db/schema';
import { ticketsRoutes } from '../../routes/tickets';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { requesterReplyDedupePrefix } from '../../services/requesterReplyNotifications';
import { assignUserToPartner, createUser, setupTestEnvironment } from './db-utils';

const app = new Hono();
app.route('/tickets', ticketsRoutes);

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
