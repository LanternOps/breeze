/**
 * AI-run helpdesk loop W07 (#4176, W00 C7/C8): offer a reply draft as a
 * "Send as AI assistant" card.
 *
 * In `review` mode this mints the W06 `ticket_ai_reply` carrier for the
 * draft's exact text plus the disclosure, and links the draft to it
 * (`ticket_drafts.intent_id`). Nothing is sent here: a person approves the
 * card, and the release (`releaseTicketReply`) runs the whole gate again.
 *
 * Order:
 *   1. load the draft, its run and its ticket (system scope, org pinned);
 *   2. the org's effective mode must be `review` for the run's own agent;
 *   3. the run must carry a prompt version (a run admitted before W07 never
 *      offers);
 *   4. compose the content with the partner's disclosure and run the content
 *      checks (gate 3..9). A hold mints nothing: it writes the
 *      `ticket.ai_reply.not_offered` audit row and the draft stays an
 *      ordinary technician draft;
 *   5. mint the intent (outside any context: its approver fan-out writes rows
 *      owned by other users);
 *   6. lock the draft, then the ticket, and link the intent. If the draft
 *      changed meanwhile, the new intent is withdrawn.
 *
 * Idempotent per draft: a draft already linked to a pending intent returns it.
 * Must be called with no DB context held. Never throws for a hold.
 */
import type { TicketReplyClass, TicketReplyHoldCode } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { tickets } from '../../db/schema/portal';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
import { resolveTicketReplyMode } from '../aiAgents/ticketReplyMode';
import { createAuditLog } from '../auditService';
import { isMergedTombstone } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { cancelOfferedReplyIntent } from './cancelOfferedReply';
import { loadAiReplyDisclosure } from './disclosure';
import { evaluateAiReplyContentChecks, type GateTicket } from './releaseGate';
import { AiReplyContentError, composeAiReplyContent } from './replyContent';
import { createTicketReplyIntent } from './replyIntent';

export type OfferReviewReplyResult =
  | { offered: true; intentId: string; recipient: string; disclosureLine: string }
  | { offered: false; reason: 'mode_draft' | 'no_prompt_version' | 'not_offerable' | 'draft_changed' | TicketReplyHoldCode };

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

interface Loaded {
  draft: typeof ticketDrafts.$inferSelect;
  run: { id: string; agentId: string; promptVersion: string | null };
  ticket: GateTicket;
}

async function loadOfferInputs(draftId: string): Promise<Loaded | null> {
  const [draft] = await db.select().from(ticketDrafts).where(eq(ticketDrafts.id, draftId)).limit(1);
  if (!draft || draft.kind !== 'reply' || draft.state !== 'active' || !draft.runId) return null;
  const [run] = await db
    .select({ id: aiAgentRuns.id, agentId: aiAgentRuns.agentId, promptVersion: aiAgentRuns.promptVersion })
    .from(aiAgentRuns)
    .where(and(eq(aiAgentRuns.id, draft.runId), eq(aiAgentRuns.orgId, draft.orgId)))
    .limit(1);
  const [ticket] = await db
    .select({
      id: tickets.id,
      orgId: tickets.orgId,
      partnerId: tickets.partnerId,
      subject: tickets.subject,
      description: tickets.description,
      submitterEmail: tickets.submitterEmail,
      requesterVerification: tickets.requesterVerification,
      deviceId: tickets.deviceId,
      deletedAt: tickets.deletedAt,
      mergedIntoTicketId: tickets.mergedIntoTicketId,
    })
    .from(tickets)
    .where(and(eq(tickets.id, draft.ticketId), eq(tickets.orgId, draft.orgId)))
    .limit(1);
  if (!run || !ticket || ticket.deletedAt || ticket.mergedIntoTicketId) return null;
  return { draft, run, ticket: ticket as GateTicket };
}

async function auditNotOffered(orgId: string, runId: string, ticketId: string, draftId: string, hold: string): Promise<void> {
  await createAuditLog({
    orgId,
    actorId: runId,
    actorType: 'ai_agent',
    initiatedBy: 'ai',
    action: 'ticket.ai_reply.not_offered',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { draftId, hold },
    result: 'denied',
  });
}

export async function offerReviewReply(input: { draftId: string }): Promise<OfferReviewReplyResult> {
  // 1..4 in one short system context.
  const prepared = await system(async () => {
    const loaded = await loadOfferInputs(input.draftId);
    if (!loaded) return { done: { offered: false, reason: 'not_offerable' } as OfferReviewReplyResult };
    const { draft, run, ticket } = loaded;

    if (draft.intentId) {
      const [existing] = await db
        .select({ id: actionIntents.id, status: actionIntents.status })
        .from(actionIntents)
        .where(and(eq(actionIntents.id, draft.intentId), eq(actionIntents.orgId, draft.orgId)))
        .limit(1);
      if (existing?.status === 'pending_approval') {
        const disclosure = await loadAiReplyDisclosure(ticket.orgId);
        return {
          done: {
            offered: true,
            intentId: existing.id,
            recipient: ticket.submitterEmail?.trim().toLowerCase() ?? '',
            disclosureLine: disclosure?.disclosureLine ?? '',
          } as OfferReviewReplyResult,
        };
      }
      return { done: { offered: false, reason: 'not_offerable' } as OfferReviewReplyResult };
    }

    const mode = await resolveTicketReplyMode(ticket.orgId);
    if (mode.mode !== 'review' || mode.agentId !== run.agentId) {
      return { done: { offered: false, reason: 'mode_draft' } as OfferReviewReplyResult };
    }
    if (!run.promptVersion) return { done: { offered: false, reason: 'no_prompt_version' } as OfferReviewReplyResult };

    const disclosure = await loadAiReplyDisclosure(ticket.orgId);
    if (!disclosure) return { done: { offered: false, reason: 'not_offerable' } as OfferReviewReplyResult };
    const body = draft.editedBody ?? draft.content;
    let content: string;
    try {
      content = composeAiReplyContent(body, disclosure.disclosureLine);
    } catch (err) {
      if (!(err instanceof AiReplyContentError)) throw err;
      await auditNotOffered(ticket.orgId, run.id, ticket.id, draft.id, 'reply_intent_invalid');
      return { done: { offered: false, reason: 'reply_intent_invalid' } as OfferReviewReplyResult };
    }
    const checks = await evaluateAiReplyContentChecks(db, {
      ticket,
      replyClass: draft.replyClass as TicketReplyClass | null,
      body,
      content,
    });
    if (!checks.ok) {
      await auditNotOffered(ticket.orgId, run.id, ticket.id, draft.id, checks.hold);
      return { done: { offered: false, reason: checks.hold } as OfferReviewReplyResult };
    }
    return {
      mint: {
        orgId: ticket.orgId,
        ticketId: ticket.id,
        runId: run.id,
        agentId: run.agentId,
        replyClass: draft.replyClass as TicketReplyClass,
        recipientEmail: checks.recipient,
        content,
        disclosureVersion: disclosure.disclosureVersion,
        disclosureLine: disclosure.disclosureLine,
        promptVersion: run.promptVersion,
      },
    };
  }, 'ticketReply.offer.prepare');
  if ('done' in prepared) return prepared.done!;
  const mint = prepared.mint!;

  // 5. Mint, contextless (createActionIntent manages its own contexts).
  const { intentId } = await createTicketReplyIntent({
    orgId: mint.orgId,
    ticketId: mint.ticketId,
    runId: mint.runId,
    agentId: mint.agentId,
    replyClass: mint.replyClass,
    recipientEmail: mint.recipientEmail,
    content: mint.content,
    disclosureVersion: mint.disclosureVersion,
    promptVersion: mint.promptVersion,
    reason: 'AI reply ready for review',
  });

  // 6. Link it: draft, then ticket (#3778 order).
  const linked = await system(async () => {
    const [draft] = await db
      .select({ id: ticketDrafts.id, state: ticketDrafts.state, intentId: ticketDrafts.intentId, ticketId: ticketDrafts.ticketId })
      .from(ticketDrafts)
      .where(and(eq(ticketDrafts.id, input.draftId), eq(ticketDrafts.orgId, mint.orgId)))
      .limit(1)
      .for('update');
    if (!draft || draft.state !== 'active') return false;
    if (draft.intentId === intentId) return true;
    if (draft.intentId) return false;
    const locked = await lockTicketForWrite(db, draft.ticketId);
    if (!locked || isMergedTombstone(locked)) return false;
    await db.update(ticketDrafts).set({ intentId }).where(and(eq(ticketDrafts.id, draft.id), eq(ticketDrafts.state, 'active')));
    return true;
  }, 'ticketReply.offer.link');
  if (!linked) {
    await cancelOfferedReplyIntent(intentId);
    return { offered: false, reason: 'draft_changed' };
  }
  return { offered: true, intentId, recipient: mint.recipientEmail, disclosureLine: mint.disclosureLine };
}
