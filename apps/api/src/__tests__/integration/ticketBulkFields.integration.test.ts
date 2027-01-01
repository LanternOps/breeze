/**
 * POST /tickets/bulk on real Postgres
 * as `breeze_app`: the route's unit suite (routes/tickets/tickets.test.ts) mocks
 * the service and the database, so it can show neither what is stored nor that
 * a statement that fails for one ticket leaves the others changed.
 */
import './setup';
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { ticketsRoutes } from '../../routes/tickets';
import { auditLogs, ticketCategories, ticketComments, ticketOutbox, tickets } from '../../db/schema';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createIntegrationTestClient, createPartner } from './db-utils';
import { getTestDb } from './setup';

afterEach(clearStatementFaults);

const admin = () => getTestDb() as any;

async function seed() {
  const app = new Hono();
  app.route('/tickets', ticketsRoutes);
  const client = await createIntegrationTestClient(app, { scope: 'partner' });
  const { partner, organization: org } = client.env;
  const ticket = async (over: Partial<typeof tickets.$inferInsert> = {}): Promise<string> => (await admin().insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `TBF-${crypto.randomUUID().slice(0, 8)}`, subject: 'bulk fields', source: 'manual', ...over,
  }).returning({ id: tickets.id }))[0].id;
  const category = async (partnerId: string, isActive = true): Promise<string> => (await admin().insert(ticketCategories).values({
    partnerId, name: `Category ${crypto.randomUUID().slice(0, 8)}`, isActive,
  }).returning({ id: ticketCategories.id }))[0].id;
  const bulk = async (body: object) => {
    const res = await client.post('/tickets/bulk', body);
    return { status: res.status, body: await res.json() };
  };
  return { partner, user: client.env.user, ticket, category, bulk };
}
const stored = async (id: string) => (await admin().select().from(tickets).where(eq(tickets.id, id)))[0];

describe('bulk change of priority, category and type', () => {
  it('stores the one field, and skips a ticket that has the value already and a merged one', async () => {
    const s = await seed();
    const plain = await s.ticket();
    const urgent = await s.ticket({ priority: 'urgent' });
    const merged = await s.ticket({ mergedIntoTicketId: plain, mergedAt: new Date(), status: 'closed' });
    const ticketIds = [plain, urgent, merged];
    const inactive = await s.category(s.partner.id, false);

    expect(await s.bulk({ ticketIds, action: 'priority', priority: 'urgent' })).toMatchObject({
      status: 200, body: { data: { updated: 1, skipped: 2, failed: 0, skippedReasons: { UNCHANGED: 1, TICKET_MERGED: 1 } } },
    });
    // An inactive category is taken, as PATCH /tickets/:id takes it.
    expect(await s.bulk({ ticketIds, action: 'category', categoryId: inactive })).toMatchObject({
      status: 200, body: { data: { updated: 2, skippedReasons: { TICKET_MERGED: 1 } } },
    });
    expect(await stored(urgent)).toMatchObject({ categoryId: inactive });
    expect(await s.bulk({ ticketIds: [plain, urgent], action: 'category', categoryId: null })).toMatchObject({ status: 200, body: { data: { updated: 2 } } });
    expect(await s.bulk({ ticketIds, action: 'type', ticketType: 'problem' })).toMatchObject({ status: 200, body: { data: { updated: 2 } } });
    expect(await stored(plain)).toMatchObject({ priority: 'urgent', categoryId: null, ticketType: 'problem' });
    expect(await stored(merged)).toMatchObject({ priority: 'normal', categoryId: null, ticketType: 'incident' });
  });

  it('refuses an unknown category and one of another partner with a 400, and changes nothing', async () => {
    const s = await seed();
    const id = await s.ticket();
    const foreign = await s.category((await createPartner()).id);
    expect(await s.bulk({ ticketIds: [id], action: 'category', categoryId: foreign })).toMatchObject({ status: 400, body: { code: 'CATEGORY_WRONG_PARTNER' } });
    expect(await s.bulk({ ticketIds: [id], action: 'category', categoryId: crypto.randomUUID() })).toMatchObject({ status: 400, body: { code: 'CATEGORY_NOT_FOUND' } });
    expect(await stored(id)).toMatchObject({ categoryId: null });
  });

  it('a statement that fails for one ticket counts it as failed and keeps the change of the others', async () => {
    const s = await seed();
    const [first, broken, last] = [await s.ticket(), await s.ticket(), await s.ticket()];
    await failWritesOn('tickets', { ops: 'UPDATE', when: `OLD.id = '${broken}'` });
    expect(await s.bulk({ ticketIds: [first, broken, last], action: 'priority', priority: 'high' })).toMatchObject({
      status: 200, body: { data: { updated: 2, skipped: 0, failed: 1, total: 3 } },
    });
    expect((await Promise.all([first, broken, last].map(stored))).map((t) => t.priority)).toEqual(['high', 'normal', 'high']);
  });
});

describe('bulk assign, status and delete: a statement that fails for one ticket', () => {
  const ACTIONS = [
    { action: 'assign', audit: 'ticket.assign', outbox: 'ticket.assigned', body: (userId: string) => ({ assigneeId: userId }) },
    { action: 'status', audit: 'ticket.status_change', outbox: 'ticket.status_changed', body: () => ({ status: 'pending' }) },
    { action: 'delete', audit: 'ticket.delete', outbox: null, body: () => ({}) },
  ] as const;
  const changed = (action: string, t: typeof tickets.$inferSelect) =>
    action === 'assign' ? t.assignedTo !== null : action === 'status' ? t.status === 'pending' : t.deletedAt !== null;
  const outboxOf = async (id: string) => (await admin().select().from(ticketOutbox).where(eq(ticketOutbox.ticketId, id))).map((r: { eventType: string }) => r.eventType);
  const auditsOf = async (id: string, action: string) => (await admin().select().from(auditLogs).where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, action)))).length;
  const commentsOf = async (id: string) => (await admin().select().from(ticketComments).where(eq(ticketComments.ticketId, id))).length;

  it.each(ACTIONS)('$action: counts it as failed, keeps the others, and announces only those, once', async ({ action, audit, outbox, body }) => {
    const s = await seed();
    const [first, broken, last] = [await s.ticket({ status: 'open' }), await s.ticket({ status: 'open' }), await s.ticket({ status: 'open' })];
    await failWritesOn('tickets', { ops: 'UPDATE', when: `OLD.id = '${broken}'` });

    expect(await s.bulk({ ticketIds: [first, broken, last], action, ...body(s.user.id) })).toMatchObject({
      status: 200, body: { data: { updated: 2, skipped: 0, failed: 1, total: 3 } },
    });

    expect((await Promise.all([first, broken, last].map(stored))).map((t) => changed(action, t))).toEqual([true, false, true]);
    for (const id of [first, last]) {
      expect(await outboxOf(id)).toEqual(outbox ? [outbox] : []);
      expect(await auditsOf(id, audit)).toBe(1);
    }
    expect(await outboxOf(broken)).toEqual([]);
    expect(await auditsOf(broken, audit)).toBe(0);
  });

  // The ticket itself was written before the statement that fails.
  it.each(ACTIONS.filter((a) => a.outbox))('$action: a ticket whose last statement fails is taken back whole', async ({ action, audit, outbox, body }) => {
    const s = await seed();
    const [first, broken, last] = [await s.ticket({ status: 'open' }), await s.ticket({ status: 'open' }), await s.ticket({ status: 'open' })];
    await failWritesOn('ticket_outbox', { ops: 'INSERT', when: `NEW.ticket_id = '${broken}'` });

    expect(await s.bulk({ ticketIds: [first, broken, last], action, ...body(s.user.id) })).toMatchObject({
      status: 200, body: { data: { updated: 2, skipped: 0, failed: 1, total: 3 } },
    });

    expect((await Promise.all([first, broken, last].map(stored))).map((t) => changed(action, t))).toEqual([true, false, true]);
    expect(await Promise.all([first, broken, last].map(commentsOf))).toEqual([1, 0, 1]);
    expect(await Promise.all([first, broken, last].map(outboxOf))).toEqual([[outbox], [], [outbox]]);
    expect(await auditsOf(broken, audit)).toBe(0);
  });
});
