/**
 * `manage_tickets` `bulk_update` on real Postgres as `breeze_app`, by the rules of
 * POST /tickets/bulk (ticketBulkFields.integration.test.ts): a savepoint for each
 * ticket, one order by id, and a value that a ticket has already is not written.
 * The unit suite (services/aiToolsTicketBulk.test.ts) mocks the service and the
 * database, so it can show neither what is stored nor what a request keeps.
 */
import './setup';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, withDbAccessContext } from '../../db';
import { auditLogs, ticketComments, ticketOutbox, ticketStatuses, tickets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { AiTool } from '../../services/aiTools';
import { registerTicketingTools } from '../../services/aiToolsTicketing';
import { getTicketEventsQueue } from '../../services/ticketEvents';
import { clearStatementFaults, failReadsOfRow, failWritesOn, slowUpdatesOn } from './caughtQueryFaults';
import { assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { getTestDb } from './setup';

afterEach(clearStatementFaults);
afterAll(async () => { await getTicketEventsQueue().close().catch(() => {}); });

const admin = () => getTestDb() as any;
const tool = (() => {
  const registry = new Map<string, AiTool>();
  registerTicketingTools(registry);
  return registry.get('manage_tickets')!;
})();

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, email: `bulk-${crypto.randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }]);
  await assignUserToPartner(user.id, partner.id, role.id, 'all');
  const auth = {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: 'tech@example.com', name: 'Tech', isPlatformAdmin: false },
    token: {} as AuthContext['token'],
    partnerId: partner.id,
    orgId: null,
    scope: 'partner',
    partnerOrgAccess: 'all',
    accessibleOrgIds: [org.id],
    orgCondition: (col: PgColumn) => inArray(col, [org.id]),
    canAccessOrg: (id: string) => id === org.id,
    canAccessSite: () => true,
    aiOrigin: { kind: 'ai_assistant', sessionId: 'ticket-bulk' },
  } as unknown as AuthContext;
  const ticket = async (over: Partial<typeof tickets.$inferInsert> = {}): Promise<string> => (await admin().insert(tickets).values({
    orgId: org.id, partnerId: partner.id, ticketNumber: `ATB-${crypto.randomUUID().slice(0, 8)}`, subject: 'assistant bulk', source: 'manual', status: 'open', ...over,
  }).returning({ id: tickets.id }))[0].id;
  /** In the order of their ids, which is the order the tool works in. */
  const three = async () => [await ticket(), await ticket(), await ticket()].sort() as [string, string, string];
  /** One call, in one request transaction, as the assistant and MCP run it. Rejects when that transaction does. */
  const bulk = async (input: object): Promise<Record<string, unknown>> => JSON.parse(await withDbAccessContext(
    { scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: user.id, currentPartnerId: partner.id },
    async () => {
      // `failReadsOfRow` raises for each row that a plan visits. By the index only the
      // row that is asked for is visited, whatever the statistics of the table say.
      await db.execute(sql`SET LOCAL enable_seqscan = off`);
      return tool.handler({ action: 'bulk_update', ...input }, auth);
    },
  ));
  return { partner, user, ticket, three, bulk };
}

const stored = async (id: string) => (await admin().select().from(tickets).where(eq(tickets.id, id)))[0] as typeof tickets.$inferSelect;
const commentsOf = async (id: string) => (await admin().select().from(ticketComments).where(eq(ticketComments.ticketId, id))).length;
const outboxOf = async (id: string) => (await admin().select().from(ticketOutbox).where(eq(ticketOutbox.ticketId, id))).map((r: { eventType: string }) => r.eventType);
const auditsOf = async (id: string, action: string) => (await admin().select().from(auditLogs).where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, action)))).length;
/** The jobs that the ticket queue holds for these tickets, in the order of `ids`. */
const jobsOf = async (ids: string[]): Promise<string[][]> => {
  const jobs = await getTicketEventsQueue().getJobs(['waiting', 'delayed', 'prioritized', 'paused', 'active', 'completed', 'failed']);
  return ids.map((id) => jobs.filter((job) => job.data.ticketId === id).map((job) => job.name));
};

const ACTIONS = [
  { op: 'assign', audit: 'ticket.assign', outbox: 'ticket.assigned', input: (userId: string) => ({ assigneeId: userId }), changed: (t: typeof tickets.$inferSelect) => t.assignedTo !== null },
  { op: 'status', audit: 'ticket.status_change', outbox: 'ticket.status_changed', input: () => ({ status: 'pending' }), changed: (t: typeof tickets.$inferSelect) => t.status === 'pending' },
  { op: 'priority', audit: 'ticket.update', outbox: 'ticket.updated', input: () => ({ priority: 'high' }), changed: (t: typeof tickets.$inferSelect) => t.priority === 'high' },
] as const;

describe('bulk_update: a statement that fails for one ticket', () => {
  it.each(ACTIONS)('$op: counts it as failed and keeps the change of the others', async ({ input, changed, audit, outbox }) => {
    const s = await seed();
    const ids = await s.three();
    await failWritesOn('tickets', { ops: 'UPDATE', when: `OLD.id = '${ids[1]}'` });
    expect(await s.bulk({ ticketIds: ids, ...input(s.user.id) })).toEqual({ updated: 2, skipped: 0, failed: 1, skippedReasons: {}, total: 3 });
    expect((await Promise.all(ids.map(stored))).map(changed)).toEqual([true, false, true]);
    expect(await Promise.all(ids.map(outboxOf))).toEqual([[outbox], [], [outbox]]);
    expect(await Promise.all(ids.map((id) => auditsOf(id, audit)))).toEqual([1, 0, 1]);
  });

  // The ticket itself was written before the statement that fails.
  it.each(ACTIONS)('$op: a ticket whose last statement fails is taken back whole', async ({ input, changed, audit, outbox }) => {
    const s = await seed();
    const ids = await s.three();
    await failWritesOn('ticket_outbox', { ops: 'INSERT', when: `NEW.ticket_id = '${ids[1]}'` });
    expect(await s.bulk({ ticketIds: ids, ...input(s.user.id) })).toMatchObject({ updated: 2, skipped: 0, failed: 1, total: 3 });
    expect((await Promise.all(ids.map(stored))).map(changed)).toEqual([true, false, true]);
    expect(await Promise.all(ids.map(commentsOf))).toEqual([1, 0, 1]);
    expect(await Promise.all(ids.map(outboxOf))).toEqual([[outbox], [], [outbox]]);
    expect(await auditsOf(ids[1], audit)).toBe(0);
  });

  it.each(ACTIONS.filter((a) => a.op !== 'assign'))('$op: queues one job for each ticket that is kept, and none for one that is taken back', async ({ input, outbox }) => {
    const s = await seed();
    const ids = await s.three();
    await failWritesOn('ticket_outbox', { ops: 'INSERT', when: `NEW.ticket_id = '${ids[1]}'` });
    expect(await s.bulk({ ticketIds: ids, ...input(s.user.id) })).toMatchObject({ updated: 2, failed: 1 });
    // In the order of the tickets: with the job of the last, that of the one in the middle would be there too.
    await vi.waitFor(async () => expect((await jobsOf(ids))[2]).toEqual([outbox]), { timeout: 5_000 });
    expect(await jobsOf(ids)).toEqual([[outbox], [], [outbox]]);
  });

  it('a ticket that cannot be looked up counts as failed, and the others stay changed', async () => {
    const s = await seed();
    const ids = await s.three();
    await failReadsOfRow('tickets', ids[1]);
    expect(await s.bulk({ ticketIds: [...ids, crypto.randomUUID()], priority: 'high' })).toEqual({
      updated: 2, skipped: 1, failed: 1, skippedReasons: { OUT_OF_SCOPE: 1 }, total: 4,
    });
    expect((await Promise.all(ids.map(stored))).map((t) => t.priority)).toEqual(['high', 'normal', 'high']);
  });
});

describe('bulk_update: the order of the tickets', () => {
  it('ids sent twice, in capitals and in another order count and change each ticket once', async () => {
    const s = await seed();
    const ids = await s.three();
    expect(await s.bulk({ ticketIds: [ids[2], ids[0].toUpperCase(), ids[1], ids[0], ids[2]], assigneeId: s.user.id })).toEqual({
      updated: 3, skipped: 0, failed: 0, skippedReasons: {}, total: 3,
    });
    expect(await Promise.all(ids.map(commentsOf))).toEqual([1, 1, 1]);
  });

  it('two changes of the same tickets, sent in opposite orders, both succeed', async () => {
    const s = await seed();
    const ids = await s.three();
    await slowUpdatesOn('tickets');
    expect(await Promise.all([
      s.bulk({ ticketIds: ids, priority: 'high' }),
      s.bulk({ ticketIds: [...ids].reverse(), assigneeId: s.user.id }),
    ])).toMatchObject([{ updated: 3, failed: 0 }, { updated: 3, failed: 0 }]);
    for (const id of ids) expect(await stored(id)).toMatchObject({ priority: 'high', assignedTo: s.user.id });
  });
});

describe('bulk_update: a value that a ticket has already', () => {
  it('priority: is skipped as UNCHANGED and the ticket is not written', async () => {
    const s = await seed();
    const [same, other] = [await s.ticket({ priority: 'urgent' }), await s.ticket()];
    const before = await stored(same);
    expect(await s.bulk({ ticketIds: [same, other], priority: 'urgent' })).toEqual({
      updated: 1, skipped: 1, failed: 0, skippedReasons: { UNCHANGED: 1 }, total: 2,
    });
    expect(await stored(same)).toEqual(before);
    expect(await commentsOf(same)).toBe(0);
    expect((await stored(other)).priority).toBe('urgent');
  });

  it('status: is skipped as UNCHANGED; a custom one of the same kind is replaced', async () => {
    const s = await seed();
    const status = async (name: string, isSystem: boolean): Promise<string> => (await admin().insert(ticketStatuses).values({
      partnerId: s.partner.id, name, coreStatus: 'pending', isSystem,
    }).returning({ id: ticketStatuses.id }))[0].id;
    const [system, custom] = [await status('Pending', true), await status('Waiting for parts', false)];
    const same = await s.ticket({ status: 'pending', statusId: system });
    const other = await s.ticket({ status: 'pending', statusId: custom });
    const open = await s.ticket();
    const before = await stored(same);
    expect(await s.bulk({ ticketIds: [same, other, open], status: 'pending' })).toEqual({
      updated: 2, skipped: 1, failed: 0, skippedReasons: { UNCHANGED: 1 }, total: 3,
    });
    expect((await Promise.all([same, other, open].map(stored))).map((t) => t.statusId)).toEqual([system, system, system]);
    expect(await stored(same)).toEqual(before);
    expect(await outboxOf(same)).toEqual([]);
  });

  it('is read when the turn of the ticket comes: what another change stored meanwhile is not written again', async () => {
    const s = await seed();
    const ids = await s.three();
    await slowUpdatesOn('tickets');
    const answers = await Promise.all([s.bulk({ ticketIds: ids, priority: 'high' }), s.bulk({ ticketIds: ids, priority: 'high' })]);
    // Both may meet at the first ticket and count it; the later one finds the others changed.
    const sum = (key: 'updated' | 'skipped' | 'failed') => answers.reduce((n, a) => n + (a[key] as number), 0);
    expect(sum('failed')).toBe(0);
    expect(sum('updated')).toBeLessThanOrEqual(4);
    expect(sum('updated') + sum('skipped')).toBe(6);
    expect(await Promise.all(ids.slice(1).map(commentsOf))).toEqual([1, 1]);
  });
});
