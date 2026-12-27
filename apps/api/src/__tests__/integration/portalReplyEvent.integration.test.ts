/**
 * #4176 W02 on REAL RLS (the portal's own breeze_app context, through the
 * mounted portal routes): a customer's portal reply raises the same three
 * signals an emailed reply raises.
 *
 *  1. The `ticket.commented` outbox row, inserted under the portal request's
 *     organization scope (no user id) and committed with the comment. The
 *     outbox publisher bridges it onto the event bus, which feeds AI triage,
 *     webhooks, automations and flows.
 *  2. The queue event marked `inbound`, so the notify worker never mails the
 *     requester their own words (pinned against the real worker in
 *     ticketEventsContract.test.ts). It is a BullMQ enqueue, not part of the
 *     transaction; here it is mocked and observed.
 *  3. The internal ticket.requester_replied row follows the comment row.
 *
 * Two edges are mocked: `emitTicketEvent` (the BullMQ enqueue; observed, not
 * sent) and `createAndEnqueueAgentRun` (observes triage admission without
 * starting a run). Triage's DB verification of the comment is real.
 */
import './setup';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { portalRoutes } from '../../routes/portal';
import { ticketsRoutes } from '../../routes/tickets';
import { collectRequesterReplyNotifications } from '../../jobs/ticketRequesterReplyNotify';
import { requesterReplyNotificationFromOutboxRow } from '../../jobs/ticketOutboxPublisher';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { portalUsers } from '../../db/schema';
import { hashPassword } from '../../services/password';
import { mergeTickets } from '../../services/ticketMerge';
import { createOrganization, createPartner, createUser, setupTestEnvironment } from './db-utils';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { getTestDb } from './setup';
import { handleTicketCommentedEvent } from '../../services/aiAgents/ticketHelpdeskSubscriber';
import type { BreezeEvent } from '../../services/eventBus';

const { emitTicketEventMock, createAndEnqueueAgentRunMock, outboxFault } = vi.hoisted(() => ({
  emitTicketEventMock: vi.fn(async () => {}),
  createAndEnqueueAgentRunMock: vi.fn(async () => ({ created: false, skipped: 'test' })),
  // When set, the real announce runs with an org the portal context cannot
  // reach, so the real ticket_outbox insert fails under RLS: a genuine
  // database failure inside the request transaction.
  outboxFault: { on: false },
}));
vi.mock('../../services/ticketService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ticketService')>();
  return {
    ...actual,
    announceCustomerComment: (input: Parameters<typeof actual.announceCustomerComment>[0]) =>
      actual.announceCustomerComment(outboxFault.on ? { ...input, orgId: crypto.randomUUID() } : input),
  };
});
// `emitTicketEvent` calls `enqueueTicketEvent` inside its own module, where a
// module mock never intercepts — so the exported emitter is the seam.
vi.mock('../../services/ticketEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/ticketEvents')>()),
  emitTicketEvent: emitTicketEventMock,
}));
vi.mock('../../services/aiAgents/runService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/aiAgents/runService')>()),
  createAndEnqueueAgentRun: createAndEnqueueAgentRunMock,
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);
const T = 60_000;
const PASSWORD = 'PortalPass123!';
const all = async <R>(q: ReturnType<typeof sql>): Promise<R[]> => (await getTestDb().execute(q)) as unknown as R[];

function app(): Hono {
  const a = new Hono();
  a.route('/portal', portalRoutes);
  return a;
}

async function portalUser(orgId: string, label: string): Promise<{ id: string; email: string }> {
  const email = `portal-reply-${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const [u] = await (getTestDb() as any).insert(portalUsers)
    .values({ browserAccess: 'granted', orgId, email, name: `Customer ${label}`, passwordHash: await hashPassword(PASSWORD), status: 'active' })
    .returning();
  return { id: u.id, email };
}

async function login(a: Hono, email: string, orgId: string): Promise<string> {
  const res = await a.request('/portal/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, orgId }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).accessToken as string;
}

async function ticket(orgId: string, partnerId: string, submittedBy: string, subject: string): Promise<string> {
  const [row] = await all<{ id: string }>(sql`
    INSERT INTO tickets (org_id, partner_id, subject, description, source, priority, ticket_number, internal_number, submitted_by)
    VALUES (${orgId}::uuid, ${partnerId}::uuid, ${subject}, ${`${subject} description`}, 'portal', 'normal',
            ${`PR${crypto.randomUUID().slice(0, 8).toUpperCase()}`}, ${uniqueInternalNumber()},
            ${submittedBy}::uuid)
    RETURNING id`);
  return row!.id;
}

async function seed() {
  const partner = await createPartner({ name: 'PortalReply-Partner' });
  const org = await createOrganization({ partnerId: partner.id, name: 'PortalReply-Org' });
  const user = await portalUser(org.id, 'a');
  const ticketId = await ticket(org.id, partner.id, user.id, 'Printer offline');
  const srv = app();
  return { partner, org, user, ticketId, srv, token: await login(srv, user.email, org.id) };
}

const postComment = (s: { srv: Hono; token: string }, ticketId: string, content: string) =>
  s.srv.request(`/portal/tickets/${ticketId}/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });

type OutboxRow = { org_id: string; ticket_id: string; event_type: string; payload: Record<string, unknown> };
const outboxRowsFor = (ticketId: string) => all<OutboxRow>(sql`
  SELECT org_id, ticket_id, event_type, payload FROM ticket_outbox WHERE ticket_id = ${ticketId}::uuid ORDER BY id`);

describe('a portal reply raises the inbound comment signals (#4176 W02, real RLS)', () => {
  beforeEach(() => {
    emitTicketEventMock.mockClear();
    createAndEnqueueAgentRunMock.mockClear();
    outboxFault.on = false;
  });

  runDb('stores and returns requester and participant roles for portal replies', async () => {
    const s = await seed();
    const participant = await portalUser(s.org.id, 'b');
    // A colleague can reply on the survivor when their own ticket was merged into it.
    const sourceTicketId = await ticket(s.org.id, s.partner.id, participant.id, 'Same printer offline');
    const staff = await createUser({ partnerId: s.partner.id });
    await withDbAccessContext({
      scope: 'partner', orgId: null, accessibleOrgIds: [s.org.id], accessiblePartnerIds: [s.partner.id],
      currentPartnerId: s.partner.id, userId: staff.id,
    }, () => mergeTickets(
      { sourceTicketId, intoTicketId: s.ticketId, notifyRequester: false },
      { kind: 'user', userId: staff.id, name: 'Tech' },
    ));

    const token = await login(s.srv, participant.email, s.org.id);
    expect((await postComment(s, s.ticketId, 'Printer still offline')).status).toBe(201);
    expect((await postComment({ srv: s.srv, token }, s.ticketId, 'Same here')).status).toBe(201);
    expect(await all(sql`
      SELECT portal_user_id, channel, author_role FROM ticket_comments
      WHERE ticket_id = ${s.ticketId}::uuid AND portal_user_id IS NOT NULL
    `)).toEqual(expect.arrayContaining([
      { portal_user_id: s.user.id, channel: 'portal', author_role: 'requester' },
      { portal_user_id: participant.id, channel: 'portal', author_role: 'participant' },
    ]));

    const detail = await s.srv.request(`/portal/tickets/${s.ticketId}`, {
      headers: { Authorization: `Bearer ${s.token}` },
    });
    expect(detail.status).toBe(200);
    expect((await detail.json()).ticket.comments).toEqual(expect.arrayContaining([
      expect.objectContaining({ senderPortalUserId: s.user.id, authorRole: 'requester' }),
      expect.objectContaining({ senderPortalUserId: participant.id, authorRole: 'participant' }),
    ]));
  }, T);

  runDb('a failed outbox insert fails the post and leaves no comment behind', async () => {
    const s = await seed();
    outboxFault.on = true;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let status: number;
    try {
      status = (await postComment(s, s.ticketId, 'this reply must not survive')).status;
    } finally {
      outboxFault.on = false;
      errorSpy.mockRestore();
    }
    expect(status).toBe(500);
    expect(await all(sql`SELECT id FROM ticket_comments WHERE ticket_id = ${s.ticketId}::uuid`)).toEqual([]);
    expect(await outboxRowsFor(s.ticketId)).toEqual([]);
  }, T);

  runDb('#14083: the reply moves the ticket updated time', async () => {
    const s = await seed();
    await all(sql`UPDATE tickets SET updated_at = now() - interval '1 hour' WHERE id = ${s.ticketId}::uuid`);
    const updatedAt = async () =>
      (await all<{ at: string }>(sql`SELECT updated_at::text AS at FROM tickets WHERE id = ${s.ticketId}::uuid`))[0]!.at;
    const before = await updatedAt();

    expect((await postComment(s, s.ticketId, 'Still broken this morning')).status).toBe(201);
    expect(await updatedAt() > before).toBe(true);
  }, T);

  runDb('writes ticket.commented then ticket.requester_replied and emits the inbound event', async () => {
    const s = await seed();
    const res = await postComment(s, s.ticketId, 'Still broken after the restart');
    expect(res.status).toBe(201);
    const { comment } = await res.json() as { comment: { id: string } };

    expect(await outboxRowsFor(s.ticketId)).toEqual([{
      org_id: s.org.id,
      ticket_id: s.ticketId,
      event_type: 'ticket.commented',
      payload: { commentId: comment.id, isPublic: true, originPrincipalKind: 'user', originPrincipalId: null },
    }, {
      org_id: s.org.id,
      ticket_id: s.ticketId,
      event_type: 'ticket.requester_replied',
      payload: { commentId: comment.id, previousTicketId: null, channel: 'portal', liveUserId: null },
    }]);
    // The origin the outbox row names is the stored row's, not an assumption.
    expect(await all(sql`
      SELECT origin_principal_kind, origin_principal_id FROM ticket_comments WHERE id = ${comment.id}::uuid`))
      .toEqual([{ origin_principal_kind: 'user', origin_principal_id: null }]);

    expect(emitTicketEventMock).toHaveBeenCalledTimes(1);
    expect(emitTicketEventMock).toHaveBeenCalledWith({
      type: 'ticket.commented',
      ticketId: s.ticketId,
      orgId: s.org.id,
      partnerId: s.partner.id,
      actorUserId: null,
      payload: { commentId: comment.id, isPublic: true, inbound: true },
    });
  }, T);

  runDb('the outbox row, delivered as the publisher shapes it, passes triage verification and admits once', async () => {
    const s = await seed();
    const res = await postComment(s, s.ticketId, 'Printer shows error 49');
    expect(res.status).toBe(201);
    const { comment } = await res.json() as { comment: { id: string } };

    // The publisher publishes `{ ticketId, ...payload }` under the row's org
    // (ticketOutboxPublisher.ts publishClaimedRows); build the bus event from
    // the committed row itself.
    const [row] = await outboxRowsFor(s.ticketId);
    expect(row).toBeDefined();
    const event = {
      id: 'evt-portal-reply-1',
      type: row!.event_type,
      orgId: row!.org_id,
      source: 'ticket-outbox-publisher',
      priority: 'normal',
      timestamp: new Date().toISOString(),
      payload: { ticketId: row!.ticket_id, ...row!.payload },
    } as unknown as BreezeEvent;
    await handleTicketCommentedEvent(event);

    expect(createAndEnqueueAgentRunMock).toHaveBeenCalledTimes(1);
    expect(createAndEnqueueAgentRunMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: s.org.id,
      ticketId: s.ticketId,
      triggerKind: 'ticket',
      profile: 'triage',
      dedupeKey: `ticket-commented:${comment.id}`,
    }));
  }, T);

  runDb('a reply to a resolved ticket leaves it resolved and lists it in the assignee\'s Unread replies', async () => {
    const tech = await setupTestEnvironment({
      scope: 'partner', rolePermissions: [{ resource: 'tickets', action: 'read' }],
    });
    const user = await portalUser(tech.organization.id, 'a');
    const ticketId = await ticket(tech.organization.id, tech.partner.id, user.id, 'Printer offline');
    await all(sql`UPDATE tickets SET status = 'resolved', resolved_at = now(), assigned_to = ${tech.user.id}::uuid WHERE id = ${ticketId}::uuid`);
    const srv = app();
    srv.route('/tickets', ticketsRoutes);
    const unreadInOpenTab = async () => {
      const res = await srv.request('/tickets?statusGroup=open&assignee=me&unreadReplies=true', {
        headers: { Authorization: `Bearer ${tech.token}` },
      });
      expect(res.status).toBe(200);
      const { data, pagination } = await res.json() as {
        data: Array<{ id: string; status: string; unreadReplies: number }>; pagination: { total: number };
      };
      return { rows: data.map(({ id, status, unreadReplies }) => ({ id, status, unreadReplies })), total: pagination.total };
    };
    expect(await unreadInOpenTab()).toEqual({ rows: [], total: 0 });

    const token = await login(srv, user.email, tech.organization.id);
    expect((await postComment({ srv, token }, ticketId, 'Thanks, all good')).status).toBe(201);
    expect(await all(sql`SELECT status FROM tickets WHERE id = ${ticketId}::uuid`)).toEqual([{ status: 'resolved' }]);

    // The publisher queues this row for the notify worker, which runs the collector.
    const [row] = await all<Parameters<typeof requesterReplyNotificationFromOutboxRow>[0]>(sql`
      SELECT id, org_id, ticket_id, event_type, payload FROM ticket_outbox
      WHERE ticket_id = ${ticketId}::uuid AND event_type = 'ticket.requester_replied'`);
    const event = requesterReplyNotificationFromOutboxRow(row!);
    if (event?.type !== 'ticket.requester_replied') throw new Error('no requester reply event');
    await withSystemDbAccessContext(() => collectRequesterReplyNotifications(event, event.eventId!));

    expect(await unreadInOpenTab()).toEqual({ rows: [{ id: ticketId, status: 'resolved', unreadReplies: 1 }], total: 1 });
    expect(await all(sql`SELECT status FROM tickets WHERE id = ${ticketId}::uuid`)).toEqual([{ status: 'resolved' }]);
  }, T);

  runDb('a reply to another org\'s ticket writes no comment, no outbox row and no event', async () => {
    const s = await seed();
    const other = await seed();
    const res = await postComment(s, other.ticketId, 'not my ticket');
    expect(res.status).toBe(404);

    expect(await all(sql`SELECT id FROM ticket_comments WHERE ticket_id = ${other.ticketId}::uuid`)).toEqual([]);
    expect(await outboxRowsFor(other.ticketId)).toEqual([]);
    expect(emitTicketEventMock).not.toHaveBeenCalled();
  }, T);
});
