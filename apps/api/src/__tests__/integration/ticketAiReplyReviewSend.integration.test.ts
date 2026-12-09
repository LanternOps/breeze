/**
 * AI-run helpdesk loop W07 (#4176, W00 C7/C8) — the reviewed AI reply on real
 * Postgres: offer, decide, release, as the app role and system context the
 * product uses. Only the mailer is mocked.
 *
 * The release worker's own step (CAS approved -> executing) is done with
 * `transitionIntent`, then `releaseTicketReply` runs the real release handler.
 * Where a case expects a refusal it asserts the handler's answer, the audit
 * row it wrote and that no comment exists, so a fixture that never reached the
 * gate cannot read as a pass.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  auditLogs,
  authenticatorPolicies,
  ticketComments,
  ticketDrafts,
  ticketEmailInbound,
  tickets,
} from '../../db/schema';
import { approvalRoutes } from '../../routes/approvals';
import { ticketsRoutes } from '../../routes/tickets';
import { transitionIntent } from '../../services/actionIntents/intentService';
import { resolveTicketReplyMode } from '../../services/aiAgents/ticketReplyMode';
import { registerAgentRunEnqueuer } from '../../services/aiAgents/runService';
import { handleTicketCommentedEvent } from '../../services/aiAgents/ticketHelpdeskSubscriber';
import type { BreezeEvent } from '../../services/eventBus';
import { offerReviewReply } from '../../services/ticketReply/offerReviewReply';
import { releaseTicketReply } from '../../services/ticketReply/releaseReply';
import { loadTicketReplyStates } from '../../services/ticketReply/sendAsAi';
import { addAiTriageNote } from '../../services/ticketService';
import { insertReplyIntent } from './aiReplyIntentFixtures';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';
import { getTestDb } from './setup';
import {
  approveIntent,
  composedContent,
  createMfaClient,
  createSecondMfaClient,
  discardDraft,
  DRAFT_BODY,
  insertExtraTicket,
  insertReplyDraft,
  offerOne,
  releaseApproved,
  REQUESTER,
  seedPublishedAiReplies,
  seedReviewWorld,
  sendOneReply,
  type ReviewWorld,
} from './ticketAiReplyReviewFixtures';
import type { AuthContext } from '../../middleware/auth';

// The mailer is the only thing mocked: nothing in the reply path may reach a
// real transport, and a test must never depend on one.
vi.mock('../../services/email', () => ({ getEmailService: () => null }));

// Agent admission resolves a model first; the placeholder platform key makes it resolvable.
usePlatformAiKeyPlaceholder();

beforeEach(() => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  // The integration setup parks the platform default's enforcement date in 2999; the product's
  // default has been past since 2026-11-05, and the ceremony cases must run under it.
  vi.stubEnv('APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM', '2026-11-05T00:00:00.000Z');
});

const DISCLOSURE_RUN_NOTE = 'Printer spooler crashed twice; likely a driver issue.';

async function commentsOf(ticketId: string) {
  return (getTestDb() as any).select().from(ticketComments).where(eq(ticketComments.ticketId, ticketId)) as Promise<Array<typeof ticketComments.$inferSelect>>;
}
async function aiReplyComments(ticketId: string) {
  return (await commentsOf(ticketId)).filter((c) => c.replyIntentId !== null);
}
async function intentRow(id: string) {
  const [row] = await (getTestDb() as any).select().from(actionIntents).where(eq(actionIntents.id, id));
  return row as typeof actionIntents.$inferSelect;
}
async function draftRow(id: string) {
  const [row] = await (getTestDb() as any).select().from(ticketDrafts).where(eq(ticketDrafts.id, id));
  return row as typeof ticketDrafts.$inferSelect;
}
async function intentsOfTicket(ticketId: string) {
  return (getTestDb() as any)
    .select()
    .from(actionIntents)
    .where(and(eq(actionIntents.scopeTicketId, ticketId), eq(actionIntents.actionName, 'ticket_ai_reply'))) as Promise<Array<typeof actionIntents.$inferSelect>>;
}
async function auditActions(ticketId: string): Promise<string[]> {
  const rows = (await (getTestDb() as any)
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, ticketId))) as Array<{ action: string }>;
  return rows.map((r) => r.action);
}

/** A held release: the handler's answer names the hold; a hold writes its audit row and no comment. */
function expectHold(result: unknown, code: string): void {
  expect(result).toMatchObject({ error: expect.stringMatching(new RegExp(`^${code}:`)) });
}

function inboundFacts(over: Record<string, unknown> = {}) {
  return {
    v: 1,
    autoSubmitted: null,
    precedence: null,
    xLoop: null,
    returnPath: `<${REQUESTER}>`,
    outboundMarker: null,
    messageId: `<${randomUUID()}@example.com>`,
    from: REQUESTER,
    truncated: false,
    ...over,
  };
}

async function insertInbound(
  w: ReviewWorld,
  ticketId: string,
  o: { from: string; loopHeaders: unknown | null; parseStatus?: string; senderVerified?: boolean | null },
) {
  await getTestDb().insert(ticketEmailInbound).values({
    partnerId: w.partner.id,
    provider: 'mailgun',
    providerMessageId: `w07-${randomUUID()}`,
    fromAddress: o.from,
    toAddress: 'support@example.test',
    subject: 'Printer offline',
    parseStatus: o.parseStatus ?? 'matched',
    ticketId,
    raw: {},
    loopHeaders: o.loopHeaders as never,
    senderVerified: o.senderVerified === undefined ? true : o.senderVerified,
  });
}

describe('W07 reviewed AI replies: default is no send', () => {
  it('default draft mode: a reply draft is not offered and nothing is published', async () => {
    const w = await seedReviewWorld(undefined, { reviewMode: false });
    const { draftId, offer } = await offerOne(w, w.ticket.id);

    expect(offer).toEqual({ offered: false, reason: 'mode_draft' });
    expect(await intentsOfTicket(w.ticket.id)).toHaveLength(0);
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
    expect((await commentsOf(w.ticket.id)).filter((c) => c.originPrincipalKind === 'ai_agent')).toHaveLength(0);
    const draft = await draftRow(draftId);
    expect(draft.state).toBe('active');
    expect(draft.intentId).toBeNull();

    // The card state agrees: the viewer sees draft mode and no offer.
    const states = await loadTicketReplyStates({ user: { id: w.approver.id } } as unknown as AuthContext, { id: w.ticket.id, orgId: w.org.id }, [draftId]);
    expect(states[draftId]).toMatchObject({ mode: 'draft', offeredIntentId: null, canSendAsAi: false });

    // Control: the agent resolves and the ONLY thing between this draft and an offer is the
    // org's mode (default draft). Setting it to review makes the same draft offerable.
    expect(await resolveTicketReplyMode(w.org.id)).toMatchObject({ mode: 'draft', reason: 'mode_draft', agentId: w.baseline.id });
    await withSystemDbAccessContext(() =>
      db.update(aiAgents).set({ triggers: { ticketReplyMode: 'review' } }).where(eq(aiAgents.id, w.agent.id)),
    );
    expect(await resolveTicketReplyMode(w.org.id)).toMatchObject({ mode: 'review', reason: 'ok' });
    expect(await offerReviewReply({ draftId })).toMatchObject({ offered: true });
  });
});

describe('W07 reviewed AI replies: the review send', () => {
  it('review send: ai_agent origin, approver on intent, disclosure in content, purpose reply', async () => {
    const app = new Hono();
    app.route('/tickets', ticketsRoutes);
    const client = await createMfaClient(app);
    const w = await seedReviewWorld({ partnerId: client.env.partner.id, orgId: client.env.organization.id });
    const run = await w.newReviewRun(w.ticket.id);
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });

    const res = await client.post(`/tickets/${w.ticket.id}/ai-drafts/${draft.id}/send-as-ai`, { body: DRAFT_BODY });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { sent: boolean; pending?: boolean; intentId: string } };
    expect(body.data).toMatchObject({ sent: false, pending: true });
    const intentId = body.data.intentId;

    // Decided by the technician in one click: session_tap, their id on the intent.
    const decided = await intentRow(intentId);
    expect(decided.status).toBe('approved');
    expect(decided.decidedByUserId).toBe(client.env.user.id);
    expect(decided.decidedVia).toBe('session_tap');
    expect(decided.originPrincipalKind).toBe('ai_agent');
    expect(decided.requestingAgentRunId).toBe(run.id);

    // The worker CAS, then the real release.
    const released = await releaseApproved(intentId);
    expect(released).toMatchObject({ sent: true });
    const replies = await aiReplyComments(w.ticket.id);
    expect(replies).toHaveLength(1);
    const reply = replies[0]!;
    const { content, disclosureLine } = await composedContent(w.org.id, DRAFT_BODY);
    expect(reply).toMatchObject({
      authorType: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.baseline.id,
      agentRunId: run.id,
      replyIntentId: intentId,
      aiNotePurpose: 'reply',
      isPublic: true,
    });
    expect(reply.content).toBe(content);
    expect(reply.content.endsWith(disclosureLine)).toBe(true);

    const consumed = await draftRow(draft.id);
    expect(consumed).toMatchObject({ state: 'consumed', outcome: 'sent_unedited', intentId });
    expect(await auditActions(w.ticket.id)).toEqual(expect.arrayContaining(['ticket.ai_reply.send_as_ai', 'ticket.ai_reply.sent']));
  });

  it('review send leaves first_response_at null', async () => {
    const w = await seedReviewWorld();
    const sent = await sendOneReply(w, w.ticket.id);
    expect(sent.result).toMatchObject({ sent: true });
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(1);
    const [t] = await getTestDb().select({ at: tickets.firstResponseAt }).from(tickets).where(eq(tickets.id, w.ticket.id));
    expect(t?.at).toBeNull();
  });

  it('triage note and reply on one run: both rows, distinct purposes', async () => {
    const w = await seedReviewWorld();
    const run = await w.newReviewRun(w.ticket.id);
    await withSystemDbAccessContext(() => addAiTriageNote(w.ticket.id, run.id, DISCLOSURE_RUN_NOTE, w.org.id, 'Helpdesk', w.baseline.id));
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });
    const offer = await offerReviewReply({ draftId: draft.id });
    if (!offer.offered) throw new Error(`not offered: ${offer.reason}`);
    await approveIntent(offer.intentId, w.approver.id);
    expect(await releaseApproved(offer.intentId)).toMatchObject({ sent: true });

    const rows = (await commentsOf(w.ticket.id)).filter((c) => c.agentRunId === run.id);
    expect(rows).toHaveLength(2);
    const byPurpose = new Map(rows.map((r) => [r.aiNotePurpose ?? 'triage', r]));
    expect([...byPurpose.keys()].sort()).toEqual(['reply', 'triage']);
    expect(byPurpose.get('triage')).toMatchObject({ isPublic: false, replyIntentId: null });
    expect(byPurpose.get('reply')).toMatchObject({ isPublic: true, replyIntentId: offer.intentId });
  });
});

describe('W07 reviewed AI replies: release gate holds', () => {
  it('third consecutive reply holds reply_consecutive_limit; a portal reply resets the count', async () => {
    const w = await seedReviewWorld();
    expect((await sendOneReply(w, w.ticket.id, 'First answer: please restart the print spooler service.')).result).toMatchObject({ sent: true });
    expect((await sendOneReply(w, w.ticket.id, 'Second answer: is the printer showing an error code?')).result).toMatchObject({ sent: true });

    const third = await offerOne(w, w.ticket.id, 'Third answer: we are still looking into the printer.');
    if (!third.offer.offered) throw new Error(`not offered: ${third.offer.reason}`);
    await approveIntent(third.offer.intentId, w.approver.id);
    const held = await releaseApproved(third.offer.intentId);
    expectHold(held, 'reply_consecutive_limit');
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(2);
    expect(await auditActions(w.ticket.id)).toContain('ticket.ai_reply.held');
    // The draft stays active so a technician can still send it as themselves.
    expect(await draftRow(third.draftId)).toMatchObject({ state: 'active', intentId: third.offer.intentId });
    expect((await intentRow(third.offer.intentId)).status).toBe('executing');

    // The technician discards the held draft; a customer message (a portal comment, origin 'user') resets the count.
    await discardDraft(third.draftId);
    await new Promise((r) => setTimeout(r, 25));
    await getTestDb().insert(ticketComments).values({
      ticketId: w.ticket.id,
      authorName: 'Requester',
      authorType: 'portal',
      content: 'It shows error 49.4C02.',
      isPublic: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    const fourth = await sendOneReply(w, w.ticket.id, 'Fourth answer: error 49.4C02 is a firmware fault, please power-cycle the printer.');
    expect(fourth.result).toMatchObject({ sent: true });
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(3);
  });

  it('auto-generated inbound and pre-W07 inbound both hold reply_loop_suspected', async () => {
    const w = await seedReviewWorld();

    // Auto-generated: clean at offer time, an auto reply arrives before release.
    const a = await offerOne(w, w.ticket.id);
    if (!a.offer.offered) throw new Error(`not offered: ${a.offer.reason}`);
    await approveIntent(a.offer.intentId, w.approver.id);
    await insertInbound(w, w.ticket.id, { from: REQUESTER, loopHeaders: inboundFacts({ autoSubmitted: 'auto-generated' }) });
    const heldA = await releaseApproved(a.offer.intentId);
    expectHold(heldA, 'reply_loop_suspected');

    // Pre-W07 inbound (loop_headers NULL) is an unknown, and an unknown holds.
    const b = await offerOne(w, w.ticketB.id);
    if (!b.offer.offered) throw new Error(`not offered: ${b.offer.reason}`);
    await approveIntent(b.offer.intentId, w.approver.id);
    await insertInbound(w, w.ticketB.id, { from: REQUESTER, loopHeaders: null });
    const heldB = await releaseApproved(b.offer.intentId);
    expectHold(heldB, 'reply_loop_suspected');
    expect((heldB as { error: string }).error).toContain('facts_missing');

    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
    expect(await aiReplyComments(w.ticketB.id)).toHaveLength(0);
    expect(await auditActions(w.ticket.id)).toContain('ticket.ai_reply.held');

    // The offer applies the same check: with that inbound on the ticket a new draft is not offered.
    await discardDraft(b.draftId);
    const again = await offerOne(w, w.ticketB.id, 'Another attempt at an answer for the printer.');
    expect(again.offer).toEqual({ offered: false, reason: 'reply_loop_suspected' });
  });

  it('created_contact requester and Cc sender both hold; no comment row', async () => {
    const w = await seedReviewWorld();

    // created_contact: offered while verified, then the requester is found to be unverified.
    const a = await offerOne(w, w.ticket.id);
    if (!a.offer.offered) throw new Error(`not offered: ${a.offer.reason}`);
    await approveIntent(a.offer.intentId, w.approver.id);
    await getTestDb().update(tickets).set({ requesterVerification: 'created_contact' }).where(eq(tickets.id, w.ticket.id));
    expectHold(await releaseApproved(a.offer.intentId), 'reply_requester_unverified');
    // ...and the offer refuses it outright.
    await discardDraft(a.draftId);
    expect((await offerOne(w, w.ticket.id, 'A second draft for the unverified requester.')).offer).toEqual({
      offered: false,
      reason: 'reply_requester_unverified',
    });

    // Cc'd participant: the newest inbound message is from someone else.
    const b = await offerOne(w, w.ticketB.id);
    if (!b.offer.offered) throw new Error(`not offered: ${b.offer.reason}`);
    await approveIntent(b.offer.intentId, w.approver.id);
    await insertInbound(w, w.ticketB.id, { from: 'cc-colleague@example.com', loopHeaders: inboundFacts({ from: 'cc-colleague@example.com' }) });
    expectHold(await releaseApproved(b.offer.intentId), 'reply_requester_unverified');

    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
    expect(await aiReplyComments(w.ticketB.id)).toHaveLength(0);
    expect((await commentsOf(w.ticket.id)).filter((c) => c.originPrincipalKind === 'ai_agent')).toHaveLength(0);
    expect((await commentsOf(w.ticketB.id)).filter((c) => c.originPrincipalKind === 'ai_agent')).toHaveLength(0);
  });

  // Strix r4810246399: a matched row whose sender did not authenticate (the
  // Message-ID fast path writes one before the sender gate) or whose verdict
  // was never recorded is not evidence, even when it names the requester and
  // carries clean loop facts.
  it('an unauthenticated or unrecorded newest inbound holds reply_requester_unverified; no comment row', async () => {
    const w = await seedReviewWorld();

    const a = await offerOne(w, w.ticket.id);
    if (!a.offer.offered) throw new Error(`not offered: ${a.offer.reason}`);
    await approveIntent(a.offer.intentId, w.approver.id);
    await insertInbound(w, w.ticket.id, { from: REQUESTER, loopHeaders: inboundFacts(), senderVerified: false });
    const heldA = await releaseApproved(a.offer.intentId);
    expectHold(heldA, 'reply_requester_unverified');
    expect((heldA as { error: string }).error).toContain('not authenticated');

    const b = await offerOne(w, w.ticketB.id);
    if (!b.offer.offered) throw new Error(`not offered: ${b.offer.reason}`);
    await approveIntent(b.offer.intentId, w.approver.id);
    await insertInbound(w, w.ticketB.id, { from: REQUESTER, loopHeaders: inboundFacts(), senderVerified: null });
    expectHold(await releaseApproved(b.offer.intentId), 'reply_requester_unverified');

    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
    expect(await aiReplyComments(w.ticketB.id)).toHaveLength(0);

    // The offer applies the same check.
    await discardDraft(a.draftId);
    expect((await offerOne(w, w.ticket.id, 'A second draft after the unauthenticated message.')).offer).toEqual({
      offered: false,
      reason: 'reply_requester_unverified',
    });
  });

  it('org A intent on org B ticket: reply_intent_invalid, zero comments', async () => {
    const w = await seedReviewWorld();
    const run = await w.newReviewRun(w.ticket.id);
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });
    const { content } = await composedContent(w.org.id, DRAFT_BODY);
    // An org A intent, valid in every way except that it names org B's ticket.
    const intentId = await insertReplyIntent(w, {
      ticketId: w.ticket.id,
      argumentsTicketId: w.otherOrgTicket.id,
      runId: run.id,
      content,
      status: 'executing',
      agentId: w.baseline.id,
    });
    await getTestDb().update(ticketDrafts).set({ intentId }).where(eq(ticketDrafts.id, draft.id));

    const result = JSON.parse(await releaseTicketReply(intentId));
    expectHold(result, 'reply_intent_invalid');
    expect(result.error).toContain('another ticket or org');
    expect(await aiReplyComments(w.otherOrgTicket.id)).toHaveLength(0);
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
    expect(await draftRow(draft.id)).toMatchObject({ state: 'active' });

    // And an intent with no draft linked to it publishes nothing either.
    const run2 = await w.newReviewRun(w.ticketB.id);
    const orphan = await insertReplyIntent(w, { ticketId: w.ticketB.id, runId: run2.id, content, status: 'executing', agentId: w.baseline.id });
    expectHold(JSON.parse(await releaseTicketReply(orphan)), 'reply_intent_invalid');
    expect(await aiReplyComments(w.ticketB.id)).toHaveLength(0);
  });
});

describe('W07 reviewed AI replies: edits, concurrency and caps', () => {
  it('edited send cancels the offered intent; approving the old intent later publishes nothing', async () => {
    const app = new Hono();
    app.route('/tickets', ticketsRoutes);
    const client = await createMfaClient(app);
    const w = await seedReviewWorld({ partnerId: client.env.partner.id, orgId: client.env.organization.id });
    const { draftId, offer } = await offerOne(w, w.ticket.id);
    if (!offer.offered) throw new Error(`not offered: ${offer.reason}`);
    const oldIntent = offer.intentId;
    expect((await intentRow(oldIntent)).status).toBe('pending_approval');

    const edited = 'Hello, we have reviewed this and need the printer model number to continue.';
    const res = await client.post(`/tickets/${w.ticket.id}/ai-drafts/${draftId}/send-as-ai`, { body: edited });
    expect(res.status).toBe(200);
    const newIntent = ((await res.json()) as { data: { intentId: string } }).data.intentId;
    expect(newIntent).not.toBe(oldIntent);

    expect((await intentRow(oldIntent)).status).toBe('cancelled');
    expect(await draftRow(draftId)).toMatchObject({ state: 'active', intentId: newIntent, editedBody: edited });

    // Approving the old intent later is refused (it is terminal), and releasing it publishes nothing.
    expect(await transitionIntent(oldIntent, 'pending_approval', 'approved', { decidedByUserId: w.approver.id, decidedVia: 'webauthn_platform', decidedAt: new Date() })).toBe(false);
    expectHold(JSON.parse(await releaseTicketReply(oldIntent)), 'reply_intent_invalid');
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);

    // The new intent publishes the edited text, once.
    const released = await releaseApproved(newIntent);
    expect(released).toMatchObject({ sent: true });
    const replies = await aiReplyComments(w.ticket.id);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content.startsWith(edited)).toBe(true);
    expect(await draftRow(draftId)).toMatchObject({ state: 'consumed', outcome: 'sent_edited' });
  });

  it('two concurrent releases on one ticket: one sends; org cap 200 holds the 201st', async () => {
    const w = await seedReviewWorld();

    // (a) The SAME intent released twice at once: exactly one comment.
    const one = await offerOne(w, w.ticket.id);
    if (!one.offer.offered) throw new Error(`not offered: ${one.offer.reason}`);
    await approveIntent(one.offer.intentId, w.approver.id);
    expect(await transitionIntent(one.offer.intentId, 'approved', 'executing')).toBe(true);
    const [r1, r2] = await Promise.all([releaseTicketReply(one.offer.intentId), releaseTicketReply(one.offer.intentId)]);
    const parsed = [JSON.parse(r1), JSON.parse(r2)] as Array<{ sent?: true; error?: string }>;
    expect(parsed.filter((p) => p.sent)).toHaveLength(1);
    const loser = parsed.find((p) => !p.sent)!;
    expect(loser.error).toMatch(/^reply_intent_invalid:/);
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(1);

    // (b) 199 published replies already in the org's last day: two intents on two
    // tickets release together; the cap advisory lock lets one take the 200th slot
    // and holds the other.
    const filler = await insertExtraTicket(w, 'FILLER');
    await seedPublishedAiReplies(w, filler.id, 199 - 1);
    const a = await offerOne(w, w.ticketB.id);
    if (!a.offer.offered) throw new Error(`not offered: ${a.offer.reason}`);
    await approveIntent(a.offer.intentId, w.approver.id);
    expect(await transitionIntent(a.offer.intentId, 'approved', 'executing')).toBe(true);
    // Second contender: a second ticket needs its own run, so mint it on `ticket` once its
    // first reply is consumed (ticket A has a consumed draft; a new draft is allowed).
    const b = await offerOne(w, w.ticket.id, 'A follow-up answer about the printer model number.');
    if (!b.offer.offered) throw new Error(`not offered: ${b.offer.reason}`);
    await approveIntent(b.offer.intentId, w.approver.id);
    expect(await transitionIntent(b.offer.intentId, 'approved', 'executing')).toBe(true);

    const results = (await Promise.all([releaseTicketReply(a.offer.intentId), releaseTicketReply(b.offer.intentId)])).map(
      (r) => JSON.parse(r) as { sent?: true; error?: string },
    );
    expect(results.filter((r) => r.sent)).toHaveLength(1);
    const capped = results.find((r) => !r.sent)!;
    expect(capped.error).toMatch(/^reply_daily_cap: org cap 200/);
    const [{ n }] = (await getTestDb().execute(
      sql`SELECT count(*)::int AS n FROM ticket_comments c JOIN tickets t ON t.id = c.ticket_id WHERE t.org_id = ${w.org.id} AND c.reply_intent_id IS NOT NULL`,
    )) as unknown as [{ n: number }];
    expect(n).toBe(200);
  });
});

describe('W07 reviewed AI replies: approval ceremony and the generic decide', () => {
  async function routerWorld() {
    const app = new Hono();
    app.route('/tickets', ticketsRoutes);
    app.route('/approvals', approvalRoutes);
    const client = await createMfaClient(app);
    const w = await seedReviewWorld({ partnerId: client.env.partner.id, orgId: client.env.organization.id });
    return { app, client, w };
  }

  /**
   * Strix r4814347996: a technician edits the reply and presses "Send as AI
   * assistant" under a partner policy that enforces step-up; the decide is
   * refused and the ceremony abandoned, so the edit's offer stays pending. The
   * partner then relaxes the policy and a SECOND approver opens the ticket.
   */
  async function abandonedEditWorld() {
    const { app, client: first, w } = await routerWorld();
    const second = await createSecondMfaClient(app, first);
    const run = await w.newReviewRun(w.ticket.id);
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });
    const url = `/tickets/${w.ticket.id}/ai-drafts/${draft.id}/send-as-ai`;
    await withSystemDbAccessContext(() =>
      db.insert(authenticatorPolicies).values({
        partnerId: w.partner.id,
        requireEnrollment: true,
        floorOverrides: {},
        enforceFrom: new Date(Date.now() - 60 * 60_000),
      }),
    );
    const edited = 'Hello, thanks for the report. Could you send a photo of the printer display so we can read the error code?';

    const refused = await first.post(url, { body: edited });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'step_up_required' });
    const pending = (await intentsOfTicket(w.ticket.id)).filter((i) => i.status === 'pending_approval');
    expect(pending).toHaveLength(1);
    const editIntent = pending[0]!;
    expect(editIntent.decidedByUserId).toBeNull();
    expect(await draftRow(draft.id)).toMatchObject({ state: 'active', content: DRAFT_BODY, editedBody: edited, intentId: editIntent.id });

    await withSystemDbAccessContext(() => db.delete(authenticatorPolicies).where(eq(authenticatorPolicies.partnerId, w.partner.id)));
    return { first, second, w, draft, url, edited, editIntent };
  }

  it('an edit saved under a refused decide: the second approver\'s card shows the edit, they send it, and that is what is published', async () => {
    const { second, w, draft, url, edited, editIntent } = await abandonedEditWorld();

    const list = await second.get(`/tickets/${w.ticket.id}/ai-drafts`);
    expect(list.status).toBe(200);
    const cards = ((await list.json()) as { data: Array<{ id: string; content: string; editedBody: string | null; replyState?: { offeredIntentId: string | null; canSendAsAi: boolean } }> }).data;
    const card = cards.find((d) => d.id === draft.id)!;
    expect(card).toMatchObject({ content: DRAFT_BODY, editedBody: edited, replyState: { offeredIntentId: editIntent.id, canSendAsAi: true } });
    const shownText = card.editedBody ?? card.content;

    const res = await second.post(url, { body: shownText });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { sent: boolean; pending: boolean; intentId: string } };
    expect(data).toEqual({ sent: false, pending: true, intentId: editIntent.id });
    expect(await intentRow(editIntent.id)).toMatchObject({ status: 'approved', decidedByUserId: second.env.user.id });

    expect(await releaseApproved(editIntent.id)).toMatchObject({ sent: true });
    const replies = await aiReplyComments(w.ticket.id);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toBe((await composedContent(w.org.id, shownText)).content);
  });

  it('an edit saved under a refused decide: a request with no text is refused, and stale text is re-offered, so only the text the second approver sent is published', async () => {
    const { second, w, draft, url, edited, editIntent } = await abandonedEditWorld();

    // No text: refused before any work; the edit's offer stays pending and undecided.
    const empty = await second.post(url, {});
    expect(empty.status).toBe(400);
    expect(await intentRow(editIntent.id)).toMatchObject({ status: 'pending_approval', decidedByUserId: null });

    // A card still showing the original text: the edit's offer is withdrawn,
    // the text this request carried is saved and offered, and only that is decided.
    const res = await second.post(url, { body: DRAFT_BODY });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { sent: boolean; pending: boolean; intentId: string } };
    expect(data).toMatchObject({ sent: false, pending: true });
    expect(data.intentId).not.toBe(editIntent.id);
    expect(await intentRow(editIntent.id)).toMatchObject({ status: 'cancelled', decidedByUserId: null });
    expect(await intentRow(data.intentId)).toMatchObject({ status: 'approved', decidedByUserId: second.env.user.id });
    expect(await draftRow(draft.id)).toMatchObject({ state: 'active', editedBody: DRAFT_BODY, intentId: data.intentId });

    expectHold(JSON.parse(await releaseTicketReply(editIntent.id)), 'reply_intent_invalid');
    expect(await releaseApproved(data.intentId)).toMatchObject({ sent: true });
    const replies = await aiReplyComments(w.ticket.id);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toBe((await composedContent(w.org.id, DRAFT_BODY)).content);
    expect(replies[0]!.content).not.toContain(edited);
  });

  it('send-as-ai under an explicit partner policy enforcing high, without a proof: 403 step_up_required, the intent stays pending, zero comments', async () => {
    const { client, w } = await routerWorld();
    await withSystemDbAccessContext(() =>
      db.insert(authenticatorPolicies).values({
        partnerId: w.partner.id,
        requireEnrollment: true,
        floorOverrides: {},
        enforceFrom: new Date(Date.now() - 60 * 60_000),
      }),
    );
    const run = await w.newReviewRun(w.ticket.id);
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });

    const res = await client.post(`/tickets/${w.ticket.id}/ai-drafts/${draft.id}/send-as-ai`, { body: DRAFT_BODY });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'step_up_required', approvalRequestId: expect.any(String) });

    const intents = await intentsOfTicket(w.ticket.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('pending_approval');
    expect(intents[0]!.decidedByUserId).toBeNull();
    const rows = await getTestDb().select().from(approvalRequests).where(eq(approvalRequests.intentId, intents[0]!.id));
    expect(rows.every((r) => r.status === 'pending')).toBe(true);
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
  });

  it('POST /tickets/:id/ai-drafts/:draftId/send-as-ai, edited, as an org technician: 200 pending, the new intent has fan-out rows, and the release publishes', async () => {
    const { client, w } = await routerWorld();
    const run = await w.newReviewRun(w.ticket.id);
    const draft = await insertReplyDraft(w, { ticketId: w.ticket.id, runId: run.id });
    const edited = 'Hello, thanks for the report. Could you confirm the printer model so we can check the driver?';

    const res = await client.post(`/tickets/${w.ticket.id}/ai-drafts/${draft.id}/send-as-ai`, { body: edited });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { sent: boolean; pending: boolean; intentId: string } };
    expect(data).toMatchObject({ sent: false, pending: true });

    const fanOut = await getTestDb().select().from(approvalRequests).where(eq(approvalRequests.intentId, data.intentId));
    expect(fanOut.length).toBeGreaterThan(0);
    expect(fanOut.some((r) => r.userId === client.env.user.id && r.status === 'approved')).toBe(true);
    expect((await intentRow(data.intentId)).status).toBe('approved');

    // #13580: a reload before the release reads the card as approved and waiting
    // to send, not as "you can't approve" (canSendAsAi is false either way).
    const pendingList = await client.get(`/tickets/${w.ticket.id}/ai-drafts`);
    expect(pendingList.status).toBe(200);
    const pendingCard = ((await pendingList.json()) as { data: Array<{ id: string; replyState?: { approvalStatus: string | null; canSendAsAi: boolean } }> }).data
      .find((d) => d.id === draft.id);
    expect(pendingCard?.replyState).toMatchObject({ approvalStatus: 'approved_pending_send', canSendAsAi: false });

    expect(await releaseApproved(data.intentId)).toMatchObject({ sent: true });
    const replies = await aiReplyComments(w.ticket.id);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content.startsWith(edited)).toBe(true);
    expect(replies[0]!.aiNotePurpose).toBe('reply');

    // Once published the draft is consumed, so a reload no longer lists the card.
    const sentList = await client.get(`/tickets/${w.ticket.id}/ai-drafts`);
    expect(sentList.status).toBe(200);
    expect(((await sentList.json()) as { data: Array<{ id: string }> }).data.some((d) => d.id === draft.id)).toBe(false);
  });

  it('the generic decide of a ticket_ai_reply row keeps the Tier-3 ladder: POST /approvals/:id/approve with no proof is 403 step_up_required', async () => {
    const { client, w } = await routerWorld();
    const { offer } = await offerOne(w, w.ticket.id);
    if (!offer.offered) throw new Error(`not offered: ${offer.reason}`);
    const [row] = await getTestDb()
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.intentId, offer.intentId), eq(approvalRequests.userId, client.env.user.id)));
    expect(row?.status).toBe('pending');

    const res = await client.post(`/approvals/${row!.id}/approve`, {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'step_up_required' });
    expect((await intentRow(offer.intentId)).status).toBe('pending_approval');
    expect(await aiReplyComments(w.ticket.id)).toHaveLength(0);
  });
});

describe('W07 reviewed AI replies: an AI reply is not a human comment', () => {
  it('handleTicketCommentedEvent on an AI reply admits no run; it counts as agent activity for the loop guard', async () => {
    registerAgentRunEnqueuer(async (runId) => ({ enqueued: true, jobId: `agent-run-${runId}` }));
    const w = await seedReviewWorld();
    const eventFor = (commentId: string): BreezeEvent => ({
      id: randomUUID(),
      type: 'ticket.commented',
      orgId: w.org.id,
      source: 'w07-integration-test',
      priority: 'normal',
      payload: { ticketId: w.ticket.id, commentId },
      metadata: { timestamp: new Date().toISOString() },
    });
    const triageRuns = async () =>
      (await (getTestDb() as any).select().from(aiAgentRuns).where(and(eq(aiAgentRuns.ticketId, w.ticket.id), eq(aiAgentRuns.profile, 'triage')))) as Array<{ dedupeKey: string }>;

    // Control: a human comment admits a triage run through this very fixture.
    const [first] = await getTestDb()
      .insert(ticketComments)
      .values({ ticketId: w.ticket.id, content: 'Still broken, any update?', isPublic: true, originPrincipalKind: 'user', createdAt: new Date(Date.now() - 60 * 60_000) })
      .returning();
    await handleTicketCommentedEvent(eventFor(first!.id));
    expect((await triageRuns()).map((r) => r.dedupeKey)).toEqual([`ticket-commented:${first!.id}`]);

    // The AI reply (a real published one) is not a human comment: its event admits nothing.
    const sent = await sendOneReply(w, w.ticket.id);
    if (!('sent' in sent.result)) throw new Error(`reply not sent: ${JSON.stringify(sent.result)}`);
    await handleTicketCommentedEvent(eventFor(sent.result.commentId));
    expect((await triageRuns()).map((r) => r.dedupeKey)).toEqual([`ticket-commented:${first!.id}`]);

    // And it is agent activity: the older human comment, redelivered, finds an
    // agent action newer than it and admits nothing new.
    await handleTicketCommentedEvent({ ...eventFor(first!.id), id: randomUUID() });
    expect(await triageRuns()).toHaveLength(1);

    // A newer human comment wakes triage again.
    await new Promise((r) => setTimeout(r, 25));
    const [second] = await getTestDb()
      .insert(ticketComments)
      .values({ ticketId: w.ticket.id, content: 'Any news on this?', isPublic: true, originPrincipalKind: 'user' })
      .returning();
    await handleTicketCommentedEvent(eventFor(second!.id));
    expect((await triageRuns()).map((r) => r.dedupeKey).sort()).toEqual(
      [`ticket-commented:${first!.id}`, `ticket-commented:${second!.id}`].sort(),
    );
  });
});
