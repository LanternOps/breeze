/**
 * AI-run helpdesk loop W07 (#4176, W00 C8): `releaseTicketReply`, the ONLY
 * publisher of a customer-visible AI reply. It is the `ticket_ai_reply`
 * carrier's release handler (W06 shipped it inert).
 *
 * The release worker has already moved the intent `approved -> executing`;
 * that CAS makes this idempotent under redelivery and under a double approval
 * from mobile and web. Everything below runs in ONE system transaction, with
 * no catch inside it, so a failed write rolls the publish back:
 *   1. lock the draft (FOR UPDATE, by intent_id), then the ticket, then the
 *      org reply-cap advisory lock (draft -> ticket is the #3778 order);
 *   2. rebuild the disclosure for the intent's pinned version (a changed
 *      partner wording is `reply_intent_invalid: disclosure_changed`) and
 *      compose the exact content: `editedBody ?? content` plus the line;
 *   3. run the ordered gate (`evaluateAiReplyRelease`); a hold writes only
 *      the `ticket.ai_reply.held` audit row and leaves the draft active;
 *   4. publish through `addTicketComment` (a savepoint in this transaction;
 *      the W06 trigger checks the row), consume the draft with W01's CAS, and
 *      write the `ticket.ai_reply.sent` audit row (the action-ledger entry).
 *
 * A concurrent loser (a unique violation on the reply's per-intent, per-draft
 * or per-run index, or the W06 guard's `intent_used`) is mapped, outside the
 * rolled-back transaction, to the same outcome as a sequential second use:
 * `reply_intent_invalid: intent_used`.
 */
import { TICKET_REPLY_INTENT_ACTION, type TicketReplyClass, type TicketReplyIntentArguments } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, type ActionIntent } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { tickets } from '../../db/schema/portal';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
import { createAuditLog } from '../auditService';
import { classifyDraftSend } from '../ticketDraftOutcome';
import { isMergedTombstone } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { addTicketComment } from '../ticketService';
import { loadAiReplyDisclosure } from './disclosure';
import { evaluateAiReplyRelease, type GateTicket } from './releaseGate';
import { AiReplyContentError, composeAiReplyContent } from './replyContent';
import { aiReplyCapLockStatement } from './replyLimits';

type ReleaseOutcome =
  | { sent: true; commentId: string }
  | { error: string };

function holdResult(code: string, detail: string): ReleaseOutcome {
  return { error: `${code}: ${detail}` };
}

/** A unique violation, or the W06 guard's intent_used, however the driver wraps it. */
export function isConcurrentReplyLoss(err: unknown): boolean {
  if (isPgUniqueViolation(err)) return true;
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth <= 5; depth++) {
    const message = (cur as { message?: unknown }).message;
    if (typeof message === 'string' && message.includes('ticket_comments_ai_reply_guard: intent_used')) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function auditHold(intent: ActionIntent, runId: string | null, ticketId: string | null, hold: string, replyClass: string | null): Promise<void> {
  await createAuditLog({
    orgId: intent.orgId,
    actorId: runId ?? intent.id,
    actorType: 'ai_agent',
    initiatedBy: 'ai',
    action: 'ticket.ai_reply.held',
    resourceType: 'ticket',
    resourceId: ticketId ?? undefined,
    details: { intentId: intent.id, hold, replyClass },
    result: 'denied',
  });
}

async function releaseInTransaction(intentId: string): Promise<ReleaseOutcome> {
  const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
  if (!intent || intent.actionName !== TICKET_REPLY_INTENT_ACTION) {
    return holdResult('reply_intent_invalid', 'not a reply intent');
  }
  const args = intent.arguments as unknown as TicketReplyIntentArguments;

  // 1. Draft, then ticket, then the org cap.
  const [draft] = await db
    .select()
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.intentId, intent.id), eq(ticketDrafts.orgId, intent.orgId)))
    .limit(1)
    .for('update');
  if (!draft) {
    await auditHold(intent, null, null, 'reply_intent_invalid', null);
    return holdResult('reply_intent_invalid', 'no draft is linked to this intent');
  }
  const locked = await lockTicketForWrite(db, draft.ticketId);
  if (!locked || locked.orgId !== intent.orgId) {
    await auditHold(intent, draft.runId, null, 'reply_intent_invalid', draft.replyClass);
    return holdResult('reply_intent_invalid', 'ticket not found');
  }
  // #8972 W1: a merged tombstone is read-only, checked under the lock.
  if (isMergedTombstone(locked)) {
    await auditHold(intent, draft.runId, locked.id, 'reply_intent_invalid', draft.replyClass);
    return holdResult('reply_intent_invalid', 'ticket was merged');
  }
  await db.execute(aiReplyCapLockStatement(locked.orgId));

  const [ticketRow] = await db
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
    .where(and(eq(tickets.id, locked.id), eq(tickets.orgId, intent.orgId)))
    .limit(1);
  const ticket = ticketRow as GateTicket | undefined;
  const [run] = draft.runId
    ? await db
      .select({ id: aiAgentRuns.id, agentId: aiAgentRuns.agentId, agentName: aiAgents.name })
      .from(aiAgentRuns)
      .innerJoin(aiAgents, eq(aiAgents.id, aiAgentRuns.agentId))
      .where(and(eq(aiAgentRuns.id, draft.runId), eq(aiAgentRuns.orgId, intent.orgId)))
      .limit(1)
    : [];
  if (!ticket || !run) {
    await auditHold(intent, draft.runId, draft.ticketId, 'reply_intent_invalid', draft.replyClass);
    return holdResult('reply_intent_invalid', 'ticket or run no longer resolves');
  }

  // 2. The disclosure the intent was offered with, and the exact content.
  const disclosure = await loadAiReplyDisclosure(ticket.orgId);
  if (!disclosure || disclosure.disclosureVersion !== args.disclosureVersion) {
    await auditHold(intent, run.id, ticket.id, 'reply_intent_invalid', draft.replyClass);
    return holdResult('reply_intent_invalid', 'disclosure_changed');
  }
  const body = draft.editedBody ?? draft.content;
  let content: string;
  try {
    content = composeAiReplyContent(body, disclosure.disclosureLine);
  } catch (err) {
    if (!(err instanceof AiReplyContentError)) throw err;
    await auditHold(intent, run.id, ticket.id, 'reply_intent_invalid', draft.replyClass);
    return holdResult('reply_intent_invalid', 'content is not composable');
  }

  // 3. The ordered gate.
  const gate = await evaluateAiReplyRelease(db, {
    intent,
    ticket,
    draft: { id: draft.id, state: draft.state, intentId: draft.intentId, replyClass: draft.replyClass as TicketReplyClass | null },
    runAgentId: run.agentId,
    body,
    content,
  });
  if (!gate.ok) {
    await auditHold(intent, run.id, ticket.id, gate.hold, draft.replyClass);
    return holdResult(gate.hold, gate.detail);
  }

  // 4. Publish, consume, record.
  const { comment } = await addTicketComment(
    ticket.id,
    { content, isPublic: true, replyIntentId: intent.id, sourceDraftId: draft.id, aiNotePurpose: 'reply' },
    { kind: 'ai_agent', agentId: run.agentId, runId: run.id, name: run.agentName },
  );

  const approvedBy = intent.decidedByUserId!;
  const consumedAt = new Date();
  const { outcome, editSimilarity } = classifyDraftSend(draft.content, body);
  const consumed = await db
    .update(ticketDrafts)
    .set({
      state: 'consumed',
      consumedBy: approvedBy,
      consumedAt,
      outcome,
      outcomeBy: approvedBy,
      outcomeAt: consumedAt,
      editSimilarity,
    })
    .where(and(eq(ticketDrafts.id, draft.id), eq(ticketDrafts.state, 'active')))
    .returning({ id: ticketDrafts.id });
  // Unreachable while the draft lock holds; throwing rolls the comment back.
  if (consumed.length === 0) throw new Error(`ticket_ai_reply release: draft ${draft.id} was consumed concurrently`);

  await createAuditLog({
    orgId: ticket.orgId,
    actorId: run.id,
    actorType: 'ai_agent',
    initiatedBy: 'ai',
    action: 'ticket.ai_reply.sent',
    resourceType: 'ticket',
    resourceId: ticket.id,
    details: {
      intentId: intent.id,
      commentId: comment.id,
      runId: run.id,
      agentId: run.agentId,
      replyClass: draft.replyClass,
      mode: 'review',
      approvedBy,
      promptVersion: args.promptVersion,
      disclosureVersion: args.disclosureVersion,
      templateVersion: null,
      outcome,
    },
    result: 'success',
  });

  return { sent: true, commentId: comment.id };
}

export async function releaseTicketReply(intentId: string): Promise<string> {
  try {
    const outcome = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => releaseInTransaction(intentId), 'ticketReply.release'));
    return JSON.stringify(outcome);
  } catch (err) {
    // Outside the rolled-back transaction: the concurrent loser reads as a
    // used intent, the same outcome as a sequential second send.
    if (isConcurrentReplyLoss(err)) return JSON.stringify(holdResult('reply_intent_invalid', 'intent_used'));
    throw err;
  }
}
