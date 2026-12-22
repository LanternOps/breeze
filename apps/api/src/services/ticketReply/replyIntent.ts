/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — `createTicketReplyIntent`, the
 * ONLY path that mints a `ticket_ai_reply` approval carrier.
 *
 * The caller composes the reply with `composeAiReplyContent(body,
 * disclosureLine)` first, passes that exact string here, and later inserts
 * exactly that string as the comment (W07: `addTicketComment({ replyIntentId
 * })`). The intent pins the content's SHA-256; the database guard
 * `ticket_comments_ai_reply_guard` refuses a comment whose bytes differ, that
 * names another ticket, run or org, or whose intent a person has not approved.
 *
 * Minted under the reply run's own `ai_agent` principal, with ticket scope,
 * as a coordinator carrier (the carrier is HUMAN_ONLY_TOOLS: no model can
 * raise it). Never with `autonomy`: the ticketAutonomousWrites lift must never
 * reach a reply. Idempotent per (run, digest), so a retried caller converges
 * on the same live intent.
 *
 * This function never writes the comment and never links a draft (W07).
 */
import { TICKET_REPLY_INTENT_ACTION, type TicketReplyClass, type TicketReplyIntentArguments } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { createActionIntent } from '../actionIntents/intentService';
import { buildAgentAuthContext } from '../aiAgents/agentAuthContext';
import { ticketReplyIntentSchema } from './replyIntentSchema';
import { AiReplyContentError, assertCanonicalAiReplyContent, computeReplyContentDigest } from './replyContent';

export { TICKET_REPLY_INTENT_ACTION };
export { computeReplyContentDigest };

export class TicketReplyIntentError extends Error {
  readonly code = 'reply_intent_invalid' as const;
  constructor(readonly detail: string) {
    super(`reply_intent_invalid: ${detail}`);
    this.name = 'TicketReplyIntentError';
  }
}

export function ticketReplyIdempotencyKey(runId: string, contentDigest: string): string {
  return `ticket-reply:${runId}:${contentDigest}`;
}

export interface CreateTicketReplyIntentInput {
  orgId: string;
  ticketId: string;
  runId: string;
  agentId: string;
  replyClass: TicketReplyClass;
  recipientEmail: string;
  /** The output of composeAiReplyContent(body, disclosureLine), inserted verbatim later. */
  content: string;
  disclosureVersion: string;
  promptVersion: string;
  templateVersion?: string;
  reason?: string;
}

const REASON_MAX = 500;

export async function createTicketReplyIntent(
  input: CreateTicketReplyIntentInput,
): Promise<{ intentId: string; contentDigest: string }> {
  try {
    assertCanonicalAiReplyContent(input.content);
  } catch (err) {
    if (err instanceof AiReplyContentError) throw new TicketReplyIntentError(err.message);
    throw err;
  }
  const contentDigest = computeReplyContentDigest(input.content);

  // The stored arguments, validated by the carrier's own schema before any
  // read: the guard compares ticketId as lowercase text, and the recipient is
  // pinned trimmed and lowercased for W07's send-time re-check.
  const parsed = ticketReplyIntentSchema.safeParse({
    ticketId: input.ticketId.toLowerCase(),
    replyClass: input.replyClass,
    recipientEmail: input.recipientEmail,
    contentDigest,
    disclosureVersion: input.disclosureVersion,
    promptVersion: input.promptVersion,
    ...(input.templateVersion !== undefined ? { templateVersion: input.templateVersion } : {}),
  });
  if (!parsed.success) {
    throw new TicketReplyIntentError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  const args: TicketReplyIntentArguments = parsed.data;

  // System-scoped lineage reads with an explicit org predicate, as
  // raiseSpecialistIntent loads them: the run, its agent and the org's partner.
  const loaded = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [run] = await db
      .select({
        id: aiAgentRuns.id,
        agentId: aiAgentRuns.agentId,
        orgId: aiAgentRuns.orgId,
        sessionId: aiAgentRuns.sessionId,
        ticketId: aiAgentRuns.ticketId,
        triggerKind: aiAgentRuns.triggerKind,
      })
      .from(aiAgentRuns)
      .where(and(eq(aiAgentRuns.id, input.runId), eq(aiAgentRuns.orgId, input.orgId)))
      .limit(1);
    if (!run) return null;
    const [agent] = await db
      .select({ id: aiAgents.id, orgId: aiAgents.orgId, partnerId: aiAgents.partnerId, name: aiAgents.name, kind: aiAgents.kind })
      .from(aiAgents)
      .where(eq(aiAgents.id, run.agentId))
      .limit(1);
    const [org] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, run.orgId))
      .limit(1);
    if (!agent || !org) return null;
    return { run, agent, org };
  }));
  if (!loaded) throw new TicketReplyIntentError('the reply run, its agent or its org no longer resolves');
  const { run, agent, org } = loaded;
  if (run.orgId !== input.orgId) throw new TicketReplyIntentError('the run belongs to another org');
  if (run.ticketId?.toLowerCase() !== args.ticketId) throw new TicketReplyIntentError('the run is not bound to this ticket');
  if (run.triggerKind !== 'ticket') throw new TicketReplyIntentError('the run is not a ticket run');
  if (run.agentId !== input.agentId || agent.id !== input.agentId) throw new TicketReplyIntentError('the run belongs to another agent');
  if (agent.kind !== 'helpdesk') throw new TicketReplyIntentError('only a helpdesk agent may reply');

  const agentAuth = buildAgentAuthContext(
    agent,
    { id: run.id, orgId: run.orgId, deviceId: null, deviceSiteId: null, sessionId: run.sessionId ?? null },
    { id: run.orgId, partnerId: org.partnerId },
  );

  const intent = await createActionIntent(agentAuth, {
    toolName: TICKET_REPLY_INTENT_ACTION,
    input: args as unknown as Record<string, unknown>,
    source: 'ai_agent',
    orgId: input.orgId,
    scope: { ticketId: args.ticketId },
    reason: (input.reason ?? `AI reply (${args.replyClass}) to ${args.recipientEmail}`).slice(0, REASON_MAX),
    actionLabel: `AI reply to ${args.recipientEmail}`,
    idempotencyKey: ticketReplyIdempotencyKey(run.id, contentDigest),
    coordinatorCarrier: true,
  });
  return { intentId: intent.id, contentDigest };
}
