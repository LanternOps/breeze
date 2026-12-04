/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — the database backstop for
 * customer-visible AI ticket comments, on real Postgres.
 *
 * Every statement runs both as the app role (breeze_app under org RLS) and in
 * system context, because the guard must refuse on its own and not only where
 * RLS happens to hide a row. Every refusal pins SQLSTATE 23514, the guard's
 * constraint name and the exact reason; the frozen-row block also proves the
 * permitted UPDATEs on the same row in the same context touch exactly one row,
 * so a refusal can never be an RLS zero-row no-op in disguise.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db';
import { actionIntents, ticketComments } from '../../db/schema';
import { addAiTriageNote } from '../../services/ticketService';
import { AI_REPLY_DIGEST_VECTORS, composeAiReplyContent, computeReplyContentDigest } from '../../services/ticketReply/replyContent';
import { createTicketReplyIntent } from '../../services/ticketReply/replyIntent';
import {
  aiReplyRow,
  asAppFor,
  asSystem,
  commentRow,
  countReplyRows,
  expectCheck,
  expectGuard,
  insertReplyIntent,
  seedReplyWorld,
  type ReplyIntentOptions,
  type ReplyWorld,
} from './aiReplyIntentFixtures';
import { getTestDb } from './setup';

type Ctx = <T>(orgId: string, fn: () => Promise<T>) => Promise<T>;
const CONTEXTS = [
  ['app role', (w: ReplyWorld): Ctx => asAppFor(w)],
  ['system context', (_w: ReplyWorld): Ctx => asSystem],
] as const;

const V0 = AI_REPLY_DIGEST_VECTORS[0]!;
const V1 = AI_REPLY_DIGEST_VECTORS[1]!;
const V1_NFD = 'Cafe\u0301 ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.';

function insertComment(run: Ctx, orgId: string, values: typeof ticketComments.$inferInsert) {
  return run(orgId, () => db.insert(ticketComments).values(values).returning());
}

/** Publishes V0 on w.ticket through a valid intent and returns the sent row. */
async function publishOne(w: ReplyWorld, run: Ctx) {
  const r = await w.newRun(w.ticket.id);
  const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
  const [sent] = await insertComment(run, w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content }));
  return { run: r, intentId, sent: sent! };
}

describe.each(CONTEXTS)('AI reply backstop: insert (%s)', (_label, ctx) => {
  it.each(AI_REPLY_DIGEST_VECTORS)('a valid approved intent publishes; Postgres hashes the stored bytes to the frozen digest', async (v) => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: v.content });
    const [row] = await insertComment(run, w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: v.content }));
    expect(row!.replyIntentId).toBe(intentId);
    const [digestRow] = (await getTestDb().execute(
      sql`SELECT encode(sha256(convert_to(content, 'UTF8')), 'hex') AS d FROM ticket_comments WHERE id = ${row!.id}`,
    )) as unknown as Array<{ d: string }>;
    expect(digestRow?.d).toBe(v.digest);
  });

  it.each(['session_tap', 'webauthn_platform', 'mobile_hw_key'])('each human decider is accepted (%s), and so is an executing intent', async (via) => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content, decidedVia: via, status: 'executing' });
    const rows = await insertComment(ctx(w), w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content }));
    expect(rows).toHaveLength(1);
  });

  it.each<[string, Pick<ReplyIntentOptions, 'releaseBy' | 'expiresAt'>]>([
    ['a live lease past expires_at (the reaper deadline is release_by)', { releaseBy: new Date(Date.now() + 10 * 60_000), expiresAt: new Date(Date.now() - 1_000) }],
    ['no lease and expires_at ahead', { releaseBy: null, expiresAt: new Date(Date.now() + 60 * 60_000) }],
  ])('the deadline is COALESCE(release_by, expires_at): %s is accepted', async (_n, deadline) => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content, ...deadline });
    const rows = await insertComment(ctx(w), w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content }));
    expect(rows).toHaveLength(1);
  });

  it('no intent: the CHECK rejects an AI public row', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    await expectCheck(
      insertComment(ctx(w), w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId: null, content: V0.content })),
      'ticket_comments_agent_public_needs_reply_intent_chk',
    );
  });

  it('a reference on a private or non-AI row: the shape CHECK rejects it', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    await expectCheck(
      insertComment(run, w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content, isPublic: false })),
      'ticket_comments_reply_intent_shape_chk',
    );
    await expectCheck(
      insertComment(run, w.org.id, {
        ticketId: w.ticket.id,
        userId: w.tech.id,
        authorType: 'internal',
        commentType: 'comment',
        content: V0.content,
        isPublic: true,
        originPrincipalKind: 'user',
        replyIntentId: intentId,
      }),
      'ticket_comments_reply_intent_shape_chk',
    );
    expect(await countReplyRows(intentId)).toBe(0);
  });

  type RefuseCase = Omit<Partial<ReplyIntentOptions>, 'ticketId' | 'runId' | 'content' | 'argumentsTicketId'> & {
    intentId?: 'random';
    intentFor?: 'ticketB';
    /** arguments.ticketId alone differs from the (correct) scope ticket. */
    argumentsTicket?: 'ticketB' | 'upper';
    commentRun?: 'other' | 'none';
    /** The exact text the intent pins (default V0). */
    intentContent?: string;
    /** The text actually inserted (default: intentContent). */
    insertedContent?: string;
  };
  it.each<[string, RefuseCase]>([
    ['intent_not_found', { intentId: 'random' }],
    ['intent_not_reply', { actionName: 'manage_tickets' }],
    ['intent_not_reply', { origin: 'chat' }],
    ['intent_not_reply', { scope: 'none' }],
    ['intent_wrong_ticket', { intentFor: 'ticketB' }],
    ['intent_wrong_ticket', { argumentsTicket: 'ticketB' }],
    ['intent_wrong_ticket', { argumentsTicket: 'upper' }],
    ['intent_wrong_run', { commentRun: 'other' }],
    ['intent_wrong_run', { commentRun: 'none' }],
    ['intent_not_approved', { decidedVia: 'webauthn_platform', decidedByUserId: null }],
    ['intent_expired', { status: 'executing', releaseBy: new Date(Date.now() - 1_000) }],
    ['intent_not_approved', { status: 'pending_approval', decidedVia: null, decidedByUserId: null, releaseBy: null }],
    ['intent_not_approved', { status: 'rejected' }],
    ['intent_not_approved', { status: 'cancelled' }],
    ['intent_not_approved', { status: 'completed' }],
    ['intent_not_approved', { status: 'expired' }],
    ['intent_not_approved', { status: 'failed' }],
    ['intent_not_approved', { decidedVia: 'policy', decidedByUserId: null }],
    ['intent_not_approved', { decidedVia: 'ticket_autonomy', decidedByUserId: null }],
    ['intent_not_approved', { decidedVia: 'policy' }],
    ['intent_not_approved', { decidedVia: null }],
    ['intent_expired', { releaseBy: new Date(Date.now() - 1_000) }],
    ['intent_expired', { releaseBy: null, expiresAt: new Date(Date.now() - 1_000) }],
    // Each byte case pins the canonical text and inserts one variant of it, so
    // only a guard that hashes the exact inserted bytes refuses all four.
    ['digest_mismatch', { contentDigest: V1.digest }],
    ['digest_mismatch', { intentContent: V1.content, insertedContent: V1_NFD }],
    ['digest_mismatch', { insertedContent: `${V0.content} ` }],
    ['digest_mismatch', { insertedContent: V0.content.replace(/\n/g, '\r\n') }],
  ])('refuses %s %j', async (reason, o) => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentTicket = o.intentFor === 'ticketB' ? w.ticketB.id : w.ticket.id;
    const {
      intentId: _i, intentFor: _f, argumentsTicket, commentRun: _c, intentContent = V0.content, insertedContent = intentContent, ...intentOpts
    } = o;
    const argumentsTicketId = argumentsTicket === 'ticketB' ? w.ticketB.id
      : argumentsTicket === 'upper' ? w.ticket.id.toUpperCase() : undefined;
    const realIntent = await insertReplyIntent(w, { ticketId: intentTicket, runId: r.id, content: intentContent, argumentsTicketId, ...intentOpts });
    const intentId = o.intentId === 'random' ? randomUUID() : realIntent;
    const commentRunId = o.commentRun === 'other' ? (await w.newRun(w.ticket.id)).id : o.commentRun === 'none' ? null : r.id;
    await expectGuard(
      insertComment(ctx(w), w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: commentRunId, intentId, content: insertedContent })),
      reason,
    );
    expect(await countReplyRows(intentId)).toBe(0);
  });

  it('refuses intent_wrong_run when the comment names another agent than the minting one', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    await expectGuard(
      insertComment(ctx(w), w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content, agentId: w.otherAgent.id })),
      'intent_wrong_run',
    );
  });

  it('a second comment on one intent is refused (intent_used); the first stays', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const { run: r, intentId } = await publishOne(w, run);
    await expectGuard(
      insertComment(run, w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content })),
      'intent_used',
    );
    expect(await countReplyRows(intentId)).toBe(1);
  });
});

describe('AI reply backstop: org binding', () => {
  it('the trigger checks the org itself, not only RLS', async () => {
    const w = await seedReplyWorld();
    const otherRun = await w.newRun(w.otherOrgTicket.id);
    // An intent in otherOrg, scoped to otherOrg's ticket (the composite
    // action_intents_scope_ticket_org_fk allows nothing else); the comment
    // lands on org's ticket. The org is checked before the ticket and run.
    const intentId = await insertReplyIntent(w, {
      ticketId: w.otherOrgTicket.id,
      runId: otherRun.id,
      content: V0.content,
      orgId: w.otherOrg.id,
    });
    const row = aiReplyRow(w, { ticketId: w.ticket.id, runId: otherRun.id, intentId, content: V0.content, agentId: w.otherAgent.id });
    // System context sees the intent: org is checked before ticket and run.
    await expectGuard(insertComment(asSystem, w.org.id, row), 'intent_wrong_org');
    // The app role in org cannot see otherOrg's intent at all.
    await expectGuard(insertComment(asAppFor(w), w.org.id, row), 'intent_not_found');
    expect(await countReplyRows(intentId)).toBe(0);
  });

  it('the app role in org cannot place a comment on another org\'s ticket at all (RLS)', async () => {
    const w = await seedReplyWorld();
    const err = await insertComment(asAppFor(w), w.org.id, {
      ticketId: w.otherOrgTicket.id,
      userId: w.tech.id,
      authorType: 'internal',
      commentType: 'comment',
      content: 'cross-org',
      isPublic: true,
      originPrincipalKind: 'user',
    }).then(() => null, (e: unknown) => e);
    expect((err as { cause?: { code?: string } })?.cause?.code).toBe('42501');
  });
});

describe('AI reply backstop: single use under concurrency', () => {
  it('two concurrent inserts on one intent (same run, separate transactions): exactly one row lands', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    const row = aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content });
    const results = await Promise.allSettled([insertComment(asSystem, w.org.id, row), insertComment(asSystem, w.org.id, row)]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(['23505', '23514']).toContain(loser.reason?.cause?.code);
    expect(await countReplyRows(intentId)).toBe(1);
  });

  it('the unique index alone refuses a second row on one intent (triggers disabled, as if the guard missed it)', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    const err = await (getTestDb() as any).transaction(async (tx: any) => {
      // session_replication_role = replica skips ordinary triggers (the guard)
      // for this transaction only; indexes and CHECKs still apply.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(ticketComments).values(aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: V0.content }));
      await tx.insert(ticketComments).values(aiReplyRow(w, { ticketId: w.ticketB.id, runId: null, intentId, content: V0.content }));
    }).then(() => null, (e: unknown) => e as { cause?: { code?: string; constraint_name?: string } });
    expect(err?.cause?.code).toBe('23505');
    expect(err?.cause?.constraint_name).toBe('ticket_comments_reply_intent_uq');
    expect(await countReplyRows(intentId)).toBe(0);
  });

  it('ticket_comments_reply_intent_uq is a valid unique partial index on reply_intent_id', async () => {
    const [ix] = (await getTestDb().execute(
      sql`SELECT i.indexdef, x.indisvalid FROM pg_indexes i JOIN pg_class c ON c.relname = i.indexname JOIN pg_index x ON x.indexrelid = c.oid WHERE i.indexname = 'ticket_comments_reply_intent_uq'`,
    )) as unknown as Array<{ indexdef: string; indisvalid: boolean }>;
    expect(ix?.indexdef).toMatch(/CREATE UNIQUE INDEX .* \(reply_intent_id\) WHERE \(reply_intent_id IS NOT NULL\)/);
    expect(ix?.indisvalid).toBe(true);
  });

  it('the old private CHECK is gone and both new CHECKs are validated', async () => {
    const rows = (await getTestDb().execute(
      sql`SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'public.ticket_comments'::regclass AND conname IN ('ticket_comments_agent_note_private_chk', 'ticket_comments_agent_public_needs_reply_intent_chk', 'ticket_comments_reply_intent_shape_chk') ORDER BY conname`,
    )) as unknown as Array<{ conname: string; convalidated: boolean }>;
    expect(rows).toEqual([
      { conname: 'ticket_comments_agent_public_needs_reply_intent_chk', convalidated: true },
      { conname: 'ticket_comments_reply_intent_shape_chk', convalidated: true },
    ]);
  });
});

describe.each(CONTEXTS)('a sent AI reply is frozen (%s)', (_label, ctx) => {
  it.each<[string, Partial<typeof ticketComments.$inferInsert> | 'fresh-intent']>([
    ['content', { content: 'edited' }],
    ['is_public', { isPublic: false }],
    ['reply_intent_id', 'fresh-intent'],
    ['origin_principal_kind', { originPrincipalKind: 'user' }],
  ])('UPDATE of %s raises frozen and changes nothing', async (_col, patch) => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const { sent } = await publishOne(w, run);
    const set = patch === 'fresh-intent' ? { replyIntentId: randomUUID() } : patch;
    await expectGuard(
      run(w.org.id, () => db.update(ticketComments).set(set).where(eq(ticketComments.id, sent.id)).returning()),
      'frozen',
    );
    expect(await commentRow(sent.id)).toMatchObject({ content: V0.content, isPublic: true, replyIntentId: sent.replyIntentId, originPrincipalKind: 'ai_agent' });
  });

  it('control: deleted_at, agent_run_id → NULL, ticket_id (merge repoint) and edited_at each update exactly one row', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const { sent } = await publishOne(w, run);
    for (const set of [{ agentRunId: null }, { ticketId: w.ticketB.id, mergedFromTicketId: w.ticket.id }, { editedAt: new Date() }, { deletedAt: new Date() }]) {
      const rows = await run(w.org.id, () => db.update(ticketComments).set(set).where(eq(ticketComments.id, sent.id)).returning());
      expect(rows, JSON.stringify(Object.keys(set))).toHaveLength(1);
    }
    expect(await commentRow(sent.id)).toMatchObject({ content: V0.content, ticketId: w.ticketB.id, agentRunId: null });
  });

  it('a no-op rewrite of the frozen columns is allowed (same values)', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const { sent } = await publishOne(w, run);
    const rows = await run(w.org.id, () =>
      db.update(ticketComments).set({ content: V0.content, isPublic: true, replyIntentId: sent.replyIntentId }).where(eq(ticketComments.id, sent.id)).returning(),
    );
    expect(rows).toHaveLength(1);
  });

  it('the guard never re-validates the intent on UPDATE (completed, then erased)', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const { sent, intentId } = await publishOne(w, run);
    await getTestDb().execute(sql`UPDATE action_intents SET status = 'completed' WHERE id = ${intentId}`);
    const rows = await run(w.org.id, () => db.update(ticketComments).set({ deletedAt: new Date() }).where(eq(ticketComments.id, sent.id)).returning());
    expect(rows).toHaveLength(1);
  });
});

describe.each(CONTEXTS)('existing comments are unaffected (%s)', (_label, ctx) => {
  it('a private AI note (addAiTriageNote) still inserts and edits', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const r = await w.newRun(w.ticket.id);
    const note = await run(w.org.id, () =>
      addAiTriageNote(w.ticket.id, r.id, 'Triage note', w.org.id, 'Helpdesk', w.agent.id),
    );
    expect(note).toBeTruthy();
    const [row] = (await getTestDb().select().from(ticketComments).where(eq(ticketComments.agentRunId, r.id))) as Array<typeof ticketComments.$inferSelect>;
    expect(row).toMatchObject({ isPublic: false, originPrincipalKind: 'ai_agent', replyIntentId: null });
    const edited = await run(w.org.id, () => db.update(ticketComments).set({ content: 'Triage note, edited' }).where(eq(ticketComments.id, row!.id)).returning());
    expect(edited).toHaveLength(1);
  });

  it('a private AI note cannot be made public, with or without a reference', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: V0.content });
    const [note] = await insertComment(run, w.org.id, aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId: null, content: V0.content, isPublic: false }));
    await expectGuard(
      run(w.org.id, () => db.update(ticketComments).set({ isPublic: true, replyIntentId: intentId }).where(eq(ticketComments.id, note!.id)).returning()),
      'publish_on_update',
    );
    await expectGuard(
      run(w.org.id, () => db.update(ticketComments).set({ isPublic: true }).where(eq(ticketComments.id, note!.id)).returning()),
      'publish_on_update',
    );
    expect(await commentRow(note!.id)).toMatchObject({ isPublic: false, replyIntentId: null });
  });

  it('a technician public comment cannot be relabelled as AI-origin (publish_on_update)', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const [c] = await insertComment(run, w.org.id, {
      ticketId: w.ticket.id, userId: w.tech.id, authorType: 'internal', commentType: 'comment', content: 'Hello', isPublic: true, originPrincipalKind: 'user',
    });
    await expectGuard(
      run(w.org.id, () => db.update(ticketComments).set({ originPrincipalKind: 'ai_agent' }).where(eq(ticketComments.id, c!.id)).returning()),
      'publish_on_update',
    );
  });

  it('a technician public comment inserts, edits and soft-deletes as before', async () => {
    const w = await seedReplyWorld();
    const run = ctx(w);
    const [c] = await insertComment(run, w.org.id, {
      ticketId: w.ticket.id, userId: w.tech.id, authorType: 'internal', commentType: 'comment', content: 'Hello', isPublic: true, originPrincipalKind: 'user',
    });
    expect(c).toBeTruthy();
    expect(await run(w.org.id, () => db.update(ticketComments).set({ content: 'Hello again', editedAt: new Date() }).where(eq(ticketComments.id, c!.id)).returning())).toHaveLength(1);
    expect(await run(w.org.id, () => db.update(ticketComments).set({ isPublic: false }).where(eq(ticketComments.id, c!.id)).returning())).toHaveLength(1);
    expect(await run(w.org.id, () => db.update(ticketComments).set({ deletedAt: new Date() }).where(eq(ticketComments.id, c!.id)).returning())).toHaveLength(1);
  });

  it('the existing operator-task note writers still insert private ai_agent rows', async () => {
    // Same row shape as humanWorkService / completionRecord: ai_agent origin,
    // private, no run link, no reference.
    const w = await seedReplyWorld();
    const run = ctx(w);
    const rows = await insertComment(run, w.org.id, {
      ticketId: w.ticket.id, userId: null, authorName: 'AI operator', authorType: 'ai_agent', commentType: 'internal',
      content: 'Operator task note', isPublic: false, originPrincipalKind: 'ai_agent', originPrincipalId: w.agent.id,
    });
    expect(rows).toHaveLength(1);
  });
});

describe('AI reply backstop: the intent row is not touched by publishing', () => {
  it('publishing reads the intent but never writes it (status unchanged)', async () => {
    const w = await seedReplyWorld();
    const { intentId } = await publishOne(w, asSystem);
    const [i] = await getTestDb().select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, intentId));
    expect(i?.status).toBe('approved');
  });
});

describe('createTicketReplyIntent mints a carrier the guard accepts (real mint)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('a minted, human-approved intent publishes exactly the composed content; a retry returns the same intent', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const content = composeAiReplyContent('We restarted the print spooler. Is it printing now?', 'This reply was written by an AI assistant.');
    const input = {
      orgId: w.org.id, ticketId: w.ticket.id, runId: r.id, agentId: w.agent.id,
      replyClass: 'info_request' as const, recipientEmail: 'Req@Example.test', content,
      disclosureVersion: '1', promptVersion: 'test-1',
    };
    const minted = await createTicketReplyIntent(input);
    expect(minted.contentDigest).toBe(computeReplyContentDigest(content));
    const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, minted.intentId));
    expect(row).toMatchObject({
      actionName: 'ticket_ai_reply', source: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: w.agent.id,
      requestingAgentRunId: r.id, scopeKind: 'ticket', scopeTicketId: w.ticket.id, approvalScope: 'supervised',
      decidedByUserId: null, status: 'pending_approval',
    });
    expect(row!.arguments).toMatchObject({ ticketId: w.ticket.id, recipientEmail: 'req@example.test', contentDigest: minted.contentDigest });

    // Unapproved, it does not publish.
    const comment = aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId: minted.intentId, content });
    await expectGuard(insertComment(asSystem, w.org.id, comment), 'intent_not_approved');

    // A person approves it (lifecycle columns the immutability trigger permits).
    await getTestDb().execute(sql`
      UPDATE action_intents
         SET status = 'approved', decided_by_user_id = ${w.approver.id}, decided_via = 'webauthn_platform',
             decided_assurance_level = 3, decided_at = now(), release_by = now() + interval '10 minutes'
       WHERE id = ${minted.intentId}`);
    const published = await insertComment(asAppFor(w), w.org.id, comment);
    expect(published).toHaveLength(1);
    expect(published[0]!.content).toBe(content);

    const again = await createTicketReplyIntent(input);
    expect(again.intentId).toBe(minted.intentId);
  });

  it('a retry after a rejection mints a fresh intent (idempotency replays live intents only)', async () => {
    const w = await seedReplyWorld();
    const r = await w.newRun(w.ticket.id);
    const content = composeAiReplyContent('Is the printer working again?', 'This reply was written by an AI assistant.');
    const input = {
      orgId: w.org.id, ticketId: w.ticket.id, runId: r.id, agentId: w.agent.id,
      replyClass: 'info_request' as const, recipientEmail: 'req@example.test', content,
      disclosureVersion: '1', promptVersion: 'test-1',
    };
    const first = await createTicketReplyIntent(input);
    await getTestDb().execute(sql`
      UPDATE action_intents
         SET status = 'rejected', decided_by_user_id = ${w.approver.id}, decided_via = 'session_tap',
             decided_assurance_level = 1, decided_at = now()
       WHERE id = ${first.intentId}`);
    const retry = await createTicketReplyIntent(input);
    expect(retry.intentId).not.toBe(first.intentId);
  });
});
