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
 * W06 shipped the release handler inert; W07 makes it the send
 * (`releaseTicketReply` → the ordered gate → `addTicketComment({ replyIntentId })`).
 */
import { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import type { AiTool, ToolHandlerContext } from './aiTools';
import { ticketReplyIntentSchema } from './ticketReply/replyIntentSchema';
import { z } from 'zod';

function jsonSchema(shape: z.ZodRawShape): AiTool['definition']['input_schema'] {
  const { $schema: _dropped, ...schema } = z.toJSONSchema(z.object(shape), { io: 'input' }) as Record<string, unknown>;
  return schema as AiTool['definition']['input_schema'];
}

/**
 * W07: the release of an approved intent publishes through
 * `releaseTicketReply`. The release worker always passes the context bag; a
 * call without it is not a release, so it refuses and writes nothing.
 */
export async function ticketAiReplyReleaseHandler(
  _input: Record<string, unknown>,
  _auth: AuthContext,
  context?: ToolHandlerContext,
): Promise<string> {
  const intentId = context?.actionIntentId;
  if (!intentId) return JSON.stringify({ error: 'reply_intent_invalid: not an approved intent release' });
  // Loaded on first release: the release chain (gate, approver checks) would
  // otherwise load with every import of the tool registry.
  const { releaseTicketReply } = await import('./ticketReply/releaseReply');
  return releaseTicketReply(intentId);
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
