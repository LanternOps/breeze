/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — the send path on real Postgres:
 * `addTicketComment({ replyIntentId })` publishes an AI reply without stamping
 * first response (a later technician reply still does), and editing a sent
 * reply through the real router is 409 AI_REPLY_IMMUTABLE, refused in the
 * service before the database guard would fire, so the request survives.
 */
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import { ticketComments, tickets } from '../../db/schema';
import { ticketsRoutes } from '../../routes/tickets';
import { addTicketComment } from '../../services/ticketService';
import { AI_REPLY_DIGEST_VECTORS } from '../../services/ticketReply/replyContent';
import { orgContext } from './agentRunLineageFixtures';
import { aiReplyRow, asSystem, commentRow, insertReplyIntent, seedReplyWorld, type ReplyWorld } from './aiReplyIntentFixtures';
import { createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const V0 = AI_REPLY_DIGEST_VECTORS[0]!;

function asApp<T>(w: ReplyWorld, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(orgContext(w.org.id, w.partner.id), fn);
}

async function ticketFirstResponse(ticketId: string): Promise<Date | null> {
  const [t] = await getTestDb().select({ at: tickets.firstResponseAt }).from(tickets).where(eq(tickets.id, ticketId));
  return t?.at ?? null;
}

describe('W06 send path: addTicketComment with a reply intent', () => {
  it('an AI reply does not stamp first response and raises its ticket.commented outbox row; a later technician public comment does stamp', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });

    const sent = await asApp(w, () =>
      addTicketComment(w.ticket.id, { content: V0.content, isPublic: true, replyIntentId: intentId }, {
        kind: 'ai_agent', agentId: w.agent.id, runId: r.id, name: 'Helpdesk',
      }),
    );
    expect(sent.firstResponseStamped).toBe(false);
    expect(await ticketFirstResponse(w.ticket.id)).toBeNull();
    expect(await commentRow(sent.comment.id)).toMatchObject({
      replyIntentId: intentId, agentRunId: r.id, isPublic: true, originPrincipalKind: 'ai_agent', originPrincipalId: w.agent.id, content: V0.content,
    });
    const outbox = (await getTestDb().execute(
      sql`SELECT payload FROM ticket_outbox WHERE ticket_id = ${w.ticket.id} AND event_type = 'ticket.commented'`,
    )) as unknown as Array<{ payload: Record<string, unknown> }>;
    expect(outbox.map((o) => o.payload)).toContainEqual(
      expect.objectContaining({ commentId: sent.comment.id, isPublic: true, originPrincipalKind: 'ai_agent' }),
    );

    const human = await asApp(w, () =>
      addTicketComment(w.ticket.id, { content: 'Hi, a technician here.', isPublic: true }, { kind: 'user', userId: w.tech.id, name: 'Tech' }),
    );
    expect(human.firstResponseStamped).toBe(true);
    expect(await ticketFirstResponse(w.ticket.id)).toBeInstanceOf(Date);
  });

  it('a second send on the same intent is refused by the guard and leaves one reply', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    const actor = { kind: 'ai_agent' as const, agentId: w.agent.id, runId: r.id, name: 'Helpdesk' };
    await asApp(w, () => addTicketComment(w.ticket.id, { content: V0.content, isPublic: true, replyIntentId: intentId }, actor));
    const err = await asApp(w, () => addTicketComment(w.ticket.id, { content: V0.content, isPublic: true, replyIntentId: intentId }, actor))
      .then(() => null, (e: unknown) => e as { cause?: { constraint_name?: string; message?: string } });
    expect(err?.cause?.constraint_name).toBe('ticket_comments_ai_reply_guard');
    expect(err?.cause?.message).toBe('ticket_comments_ai_reply_guard: intent_used');
    const [countRow] = (await getTestDb().execute(sql`SELECT count(*)::int AS n FROM ticket_comments WHERE reply_intent_id = ${intentId}`)) as unknown as Array<{ n: number }>;
    expect(countRow?.n).toBe(1);
  });
});

describe('W06 edit freeze through the real router', () => {
  it('PATCH /tickets/:id/comments/:commentId on a sent AI reply is 409 AI_REPLY_IMMUTABLE; the row and the client survive', async () => {
    const app = new Hono();
    app.route('/tickets', ticketsRoutes);
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const w = await seedReplyWorld({ partnerId: client.env.partner.id, orgId: client.env.organization.id });
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    const [sent] = await asSystem(w.org.id, () =>
      db.insert(ticketComments).values(aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content })).returning(),
    );
    const [human] = await asSystem(w.org.id, () =>
      db.insert(ticketComments).values({
        ticketId: w.ticket.id, userId: client.env.user.id, authorType: 'internal', commentType: 'comment',
        content: 'Technician note', isPublic: true, originPrincipalKind: 'user',
      }).returning(),
    );

    const res = await client.patch(`/tickets/${w.ticket.id}/comments/${sent!.id}`, { content: 'edited' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'AI_REPLY_IMMUTABLE' });
    expect((await commentRow(sent!.id))?.content).toBe(V0.content);

    const ok = await client.patch(`/tickets/${w.ticket.id}/comments/${human!.id}`, { content: 'Technician note, edited' });
    expect(ok.status).toBe(200);
    expect((await commentRow(human!.id))?.content).toBe('Technician note, edited');

    // Soft delete of the sent reply stays allowed.
    const del = await client.delete(`/tickets/${w.ticket.id}/comments/${sent!.id}`);
    expect(del.status).toBe(200);
    expect((await commentRow(sent!.id))?.deletedAt).toBeInstanceOf(Date);
  });
});
