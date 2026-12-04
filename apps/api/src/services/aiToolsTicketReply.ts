/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — the `ticket_ai_reply` approval
 * carrier.
 *
 * A customer-visible AI ticket comment consumes one approved intent of this
 * action. The carrier is human-only (HUMAN_ONLY_TOOLS): never declared to
 * chat, Helper, MCP or agents, so no model can raise it; only
 * `ticketReply/replyIntent.createTicketReplyIntent` mints it, under the reply
 * run's own `ai_agent` principal (AGENT_COORDINATOR_CARRIER_TOOLS). That gives
 * it the approvals inbox, mobile cards and approver fan-out with no new
 * approval machinery. The database guard `ticket_comments_ai_reply_guard`
 * binds the comment to this intent's ticket, run, human decision, deadline and
 * exact text.
 *
 * The release handler is INERT in W06 on purpose: even a forged, approved
 * intent fails at release instead of posting. W07 replaces the body with the
 * send (`releaseTicketReply` → `addTicketComment({ replyIntentId })`).
 */
import { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';
import type { AiTool } from './aiTools';
import { ticketReplyIntentSchema } from './ticketReply/replyIntentSchema';
import { z } from 'zod';

function jsonSchema(shape: z.ZodRawShape): AiTool['definition']['input_schema'] {
  const { $schema: _dropped, ...schema } = z.toJSONSchema(z.object(shape), { io: 'input' }) as Record<string, unknown>;
  return schema as AiTool['definition']['input_schema'];
}

export async function ticketAiReplyReleaseHandler(): Promise<string> {
  return JSON.stringify({ error: 'reply_intent_invalid: the AI reply lane is not enabled in this release' });
}

export function registerTicketReplyTools(aiTools: Map<string, AiTool>): void {
  aiTools.set(TICKET_REPLY_INTENT_ACTION, {
    tier: 3,
    domain: 'tickets',
    deviceArgs: [],
    searchHint: 'Approval card for an AI-written customer reply on a ticket; raised only by the helpdesk reply run',
    definition: {
      name: TICKET_REPLY_INTENT_ACTION,
      description: 'Approval carrier for one AI-written customer reply on a ticket. Minted only by the helpdesk reply run; releasing it posts exactly the approved text as one customer-visible comment.',
      input_schema: jsonSchema(ticketReplyIntentSchema.shape),
    },
    handler: ticketAiReplyReleaseHandler,
  });
}
