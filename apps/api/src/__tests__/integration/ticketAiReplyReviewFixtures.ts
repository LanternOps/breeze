/**
 * AI-run helpdesk loop W07 (#4176) — a `review`-mode world on real Postgres,
 * built on W06's `seedReplyWorld`.
 *
 * `seedReplyWorld` creates only an ORG-level helpdesk agent row, which
 * resolves to no agent (an org override cannot self-enable). Review mode needs
 * the partner baseline row (`orgId: null, partnerId`), whose id is what
 * `resolveEffectiveAgentSystem` returns as `agentId` and what a run must carry
 * as `ai_agent_runs.agent_id`, plus the org's own row with
 * `triggers.ticketReplyMode = 'review'`.
 *
 * Everything here is seeded with the admin connection or system context; the
 * suites call the real offer, decide and release code.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents, ticketDrafts, tickets } from '../../db/schema';
import { resolveEffectiveAgentSystem } from '../../services/aiAgents/effectivePolicy';
import { transitionIntent } from '../../services/actionIntents/intentService';
import { loadAiReplyDisclosure } from '../../services/ticketReply/disclosure';
import { composeAiReplyContent } from '../../services/ticketReply/replyContent';
import { releaseTicketReply } from '../../services/ticketReply/releaseReply';
import { offerReviewReply, type OfferReviewReplyResult } from '../../services/ticketReply/offerReviewReply';
import type { Hono } from 'hono';
import { createAccessToken } from '../../services/jwt';
import { runValues } from './agentRunLineageFixtures';
import { assignUserToOrganization, createIntegrationTestClient, createUser, type IntegrationTestClient } from './db-utils';
import { seedReplyWorld, type ReplyWorld } from './aiReplyIntentFixtures';
import { getTestDb } from './setup';

export const REQUESTER = 'requester@example.com';
export const DRAFT_BODY = 'Hello, could you tell us which printer is affected and when it last worked?';

export interface ReviewWorld extends ReplyWorld {
  /** The partner baseline helpdesk agent (the id every run and resolver uses). */
  baseline: { id: string };
  /** A running helpdesk ticket run by the BASELINE agent, with a prompt version. */
  newReviewRun(ticketId: string): Promise<{ id: string }>;
}

/** The live resolver's own output, so the run's snapshot is what real admission stores. */
async function resolvedSnapshot(orgId: string, baselineId: string) {
  const resolved = await withSystemDbAccessContext(() => resolveEffectiveAgentSystem(orgId, 'helpdesk'));
  if (!resolved || resolved.agentId !== baselineId) throw new Error('test setup: the helpdesk agent did not resolve to the partner baseline');
  return resolved;
}

function agentPolicy() {
  return {
    enabled: true,
    mode: 'shadow' as const,
    toolAllowlist: [] as string[],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 0,
  };
}

/**
 * `reviewMode: false` seeds the same world with the org row's `ticketReplyMode`
 * absent, i.e. the default (draft).
 */
export async function seedReviewWorld(
  base?: { partnerId: string; orgId: string },
  opts: { reviewMode?: boolean } = {},
): Promise<ReviewWorld> {
  const w = await seedReplyWorld(base);
  const reviewMode = opts.reviewMode ?? true;

  const [baseline] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: w.partner.id,
        orgId: null,
        kind: 'helpdesk',
        name: 'Helpdesk Baseline',
        ...agentPolicy(),
        triggers: {},
        createdBy: w.approver.id,
      })
      .returning({ id: aiAgents.id }),
  );
  await withSystemDbAccessContext(() =>
    db
      .update(aiAgents)
      .set({ ...agentPolicy(), triggers: reviewMode ? { ticketReplyMode: 'review' } : {} })
      .where(eq(aiAgents.id, w.agent.id)),
  );

  // Repliable tickets. requester_verification may be set to a verified value
  // only at INSERT (tickets_requester_verification_insert_only), so the
  // world's own tickets are replaced by ones inserted with a pinned requester
  // that matched a contact.
  const mk = async (orgId: string, label: string): Promise<{ id: string }> => {
    const [row] = await getTestDb()
      .insert(tickets)
      .values({
        orgId,
        partnerId: w.partner.id,
        ticketNumber: `W07-${label}-${randomUUID().slice(0, 8)}`,
        subject: `Review reply fixture ${label}`,
        source: 'manual',
        submitterEmail: REQUESTER,
        requesterVerification: 'matched_contact',
      })
      .returning({ id: tickets.id });
    return row!;
  };
  const ticket = await mk(w.org.id, 'A');
  const ticketB = await mk(w.org.id, 'B');
  const otherOrgTicket = await mk(w.otherOrg.id, 'OTHER');

  const orgOfTicket = new Map<string, string>([
    [ticket.id, w.org.id],
    [ticketB.id, w.org.id],
  ]);
  return {
    ...w,
    ticket,
    ticketB,
    otherOrgTicket,
    baseline: baseline!,
    async newReviewRun(ticketId: string) {
      const orgId = orgOfTicket.get(ticketId);
      if (!orgId) throw new Error(`newReviewRun: ${ticketId} is not an org A fixture ticket`);
      const policySnapshot = await resolvedSnapshot(orgId, baseline!.id);
      const [run] = await withSystemDbAccessContext(() =>
        db
          .insert(aiAgentRuns)
          .values({
            ...runValues(baseline!.id, orgId, `w07-reply-${randomUUID()}`),
            policySnapshot: policySnapshot as never,
            triggerKind: 'ticket',
            ticketId,
            status: 'running',
            promptVersion: 'triage-1',
          })
          .returning({ id: aiAgentRuns.id }),
      );
      return run!;
    },
  };
}

/** An active reply draft written by `runId`. */
export async function insertReplyDraft(
  w: ReviewWorld,
  o: { ticketId: string; runId: string; content?: string; replyClass?: 'info_request' | 'status_update' | 'fix_confirmation' | 'resolution_summary' | 'other' },
): Promise<{ id: string }> {
  const [row] = await getTestDb()
    .insert(ticketDrafts)
    .values({
      orgId: w.org.id,
      ticketId: o.ticketId,
      runId: o.runId,
      kind: 'reply',
      content: o.content ?? DRAFT_BODY,
      state: 'active',
      replyClass: o.replyClass ?? 'info_request',
    })
    .returning({ id: ticketDrafts.id });
  return row!;
}

/** run + draft + offer, the way the triage pass leaves a ticket in review mode. */
export async function offerOne(
  w: ReviewWorld,
  ticketId: string,
  body?: string,
): Promise<{ runId: string; draftId: string; offer: OfferReviewReplyResult }> {
  const run = await w.newReviewRun(ticketId);
  const draft = await insertReplyDraft(w, { ticketId, runId: run.id, ...(body !== undefined ? { content: body } : {}) });
  const offer = await offerReviewReply({ draftId: draft.id });
  return { runId: run.id, draftId: draft.id, offer };
}

/** The decision a person's approve records on the intent. */
export async function approveIntent(
  intentId: string,
  decidedByUserId: string,
  decidedVia: 'session_tap' | 'webauthn_platform' | 'mobile_hw_key' = 'webauthn_platform',
): Promise<void> {
  const ok = await transitionIntent(intentId, 'pending_approval', 'approved', {
    decidedAt: new Date(),
    decidedByUserId,
    decidedVia,
    decidedAssuranceLevel: decidedVia === 'session_tap' ? 1 : 3,
  });
  if (!ok) throw new Error(`approveIntent: ${intentId} was not pending_approval`);
}

export type ReleaseResult = { sent: true; commentId: string } | { error: string };

/** What the release worker does before the handler: CAS approved -> executing; then the handler. */
export async function releaseApproved(intentId: string): Promise<ReleaseResult> {
  const claimed = await transitionIntent(intentId, 'approved', 'executing');
  if (!claimed) throw new Error(`releaseApproved: ${intentId} was not approved`);
  return JSON.parse(await releaseTicketReply(intentId)) as ReleaseResult;
}

/** offer, approve (as `approver`), release: one full reply on `ticketId`. */
export async function sendOneReply(
  w: ReviewWorld,
  ticketId: string,
  body?: string,
): Promise<{ runId: string; draftId: string; intentId: string; result: ReleaseResult }> {
  const { runId, draftId, offer } = await offerOne(w, ticketId, body);
  if (!offer.offered) throw new Error(`sendOneReply: not offered (${offer.reason})`);
  await approveIntent(offer.intentId, w.approver.id);
  return { runId, draftId, intentId: offer.intentId, result: await releaseApproved(offer.intentId) };
}

/** The exact content a draft body composes to, with the org's disclosure. */
export async function composedContent(orgId: string, body: string): Promise<{ content: string; disclosureLine: string }> {
  const disclosure = await withSystemDbAccessContext(() => loadAiReplyDisclosure(orgId));
  if (!disclosure) throw new Error('no disclosure for the org');
  return { content: composeAiReplyContent(body, disclosure.disclosureLine), disclosureLine: disclosure.disclosureLine };
}

/**
 * `n` AI reply rows (public, reply_intent_id set) published in the last day on
 * `ticketId`, inserted with the W06 guard bypassed for this one transaction
 * (replication role "replica"; the test role is a superuser). The rows are
 * what the daily cap counts: it reads `reply_intent_id IS NOT NULL`.
 */
/** The AI-origin author/principal kind of a seeded published reply. */
const AI_ORIGIN = 'ai_agent' satisfies string;

export async function seedPublishedAiReplies(w: ReviewWorld, ticketId: string, n: number): Promise<void> {
  await (getTestDb() as any).transaction(async (tx: any) => {
    await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
    await tx.execute(sql`
      INSERT INTO ticket_comments
        (ticket_id, author_name, author_type, comment_type, content, is_public,
         origin_principal_kind, origin_principal_id, reply_intent_id, created_at)
      SELECT ${ticketId}::uuid, 'Helpdesk', ${AI_ORIGIN}, 'comment', 'seeded AI reply ' || g, true,
             ${AI_ORIGIN}, ${w.baseline.id}, gen_random_uuid(), now() - interval '1 hour' - (g || ' seconds')::interval
        FROM generate_series(1, ${n}) AS g`);
  });
}

/** A bare extra ticket in the world's org, with its own requester (so it never feeds another requester's cap). */
export async function insertExtraTicket(w: ReviewWorld, label: string, submitterEmail = 'other-requester@example.com'): Promise<{ id: string }> {
  const [row] = await getTestDb()
    .insert(tickets)
    .values({
      orgId: w.org.id,
      partnerId: w.partner.id,
      ticketNumber: `W07-${label}-${randomUUID().slice(0, 8)}`,
      subject: `Review reply fixture ${label}`,
      source: 'manual',
      submitterEmail,
      requesterVerification: 'matched_contact',
    })
    .returning({ id: tickets.id });
  return row!;
}

/**
 * An org-scope technician client whose token carries `mfa: true`: the
 * send-as-ai and approvals routes sit behind the MFA gate, which the default
 * test token (mfa false) does not pass.
 */
export async function createMfaClient(app: Hono): Promise<IntegrationTestClient> {
  return mfaClientFor(app, await createIntegrationTestClient(app, { scope: 'organization' }));
}

/**
 * A second technician in `first`'s org, with the same role and an MFA token.
 * Create it before the reply is offered: the offer fans approval rows out to
 * the approvers that exist at mint time.
 */
export async function createSecondMfaClient(app: Hono, first: IntegrationTestClient): Promise<IntegrationTestClient> {
  const { env } = first;
  const user = await createUser({ partnerId: env.partner.id, orgId: env.organization.id });
  await assignUserToOrganization(user.id, env.organization.id, env.role.id);
  return mfaClientFor(app, { ...first, env: { ...env, user } });
}

async function mfaClientFor(app: Hono, base: IntegrationTestClient): Promise<IntegrationTestClient> {
  const { env } = base;
  const token = await createAccessToken({
    sub: env.user.id,
    email: env.user.email,
    roleId: env.role.id,
    orgId: env.organization.id,
    partnerId: env.partner.id,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  const send = (method: string) => async (path: string, body?: unknown): Promise<Response> =>
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return {
    ...base,
    token,
    get: (path: string) => send('GET')(path),
    post: send('POST'),
    patch: send('PATCH'),
    put: send('PUT'),
    delete: (path: string) => send('DELETE')(path),
  };
}

/** A technician (or a test) discards a draft that a held reply left active. */
export async function discardDraft(draftId: string): Promise<void> {
  await getTestDb()
    .update(ticketDrafts)
    .set({ state: 'discarded', outcome: 'discarded' })
    .where(eq(ticketDrafts.id, draftId));
}
