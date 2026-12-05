/**
 * AI-run helpdesk loop W07 (#4176): what an approver sees for a reply card.
 *
 * The text is re-composed from the linked draft and the org's current
 * disclosure, and shown only when its digest equals the digest the intent
 * pinned: the approver reads exactly the bytes that will be published. Any
 * drift (an edited draft, a changed disclosure, a missing row) is
 * `{ readable: false }` and the approver is sent to the web.
 */
import { TICKET_REPLY_INTENT_ACTION, type TicketReplyClass, type TicketReplyIntentArguments } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { tickets } from '../../db/schema/portal';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
import { loadAiReplyDisclosure } from './disclosure';
import { AiReplyContentError, composeAiReplyContent, computeReplyContentDigest } from './replyContent';

export type TicketReplyApprovalDetail =
  | { readable: true; content: string; recipient: string; ticketNumber: string | null; replyClass: TicketReplyClass }
  | { readable: false };

const UNREADABLE: TicketReplyApprovalDetail = { readable: false };

export async function ticketReplyApprovalDetail(intentId: string, orgId: string): Promise<TicketReplyApprovalDetail> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async (): Promise<TicketReplyApprovalDetail> => {
      const [intent] = await db
        .select()
        .from(actionIntents)
        .where(and(eq(actionIntents.id, intentId), eq(actionIntents.orgId, orgId)))
        .limit(1);
      if (!intent || intent.orgId !== orgId || intent.actionName !== TICKET_REPLY_INTENT_ACTION) return UNREADABLE;
      const args = intent.arguments as unknown as TicketReplyIntentArguments | null;
      if (!args || typeof args.contentDigest !== 'string') return UNREADABLE;

      const [draft] = await db
        .select()
        .from(ticketDrafts)
        .where(and(eq(ticketDrafts.intentId, intentId), eq(ticketDrafts.orgId, orgId)))
        .limit(1);
      if (!draft) return UNREADABLE;

      const disclosure = await loadAiReplyDisclosure(orgId);
      if (!disclosure || disclosure.disclosureVersion !== args.disclosureVersion) return UNREADABLE;

      let content: string;
      try {
        content = composeAiReplyContent(draft.editedBody ?? draft.content, disclosure.disclosureLine);
      } catch (err) {
        if (err instanceof AiReplyContentError) return UNREADABLE;
        throw err;
      }
      if (computeReplyContentDigest(content) !== args.contentDigest) return UNREADABLE;

      const [ticket] = await db
        .select({ ticketNumber: tickets.ticketNumber })
        .from(tickets)
        .where(and(eq(tickets.id, args.ticketId), eq(tickets.orgId, orgId)))
        .limit(1);

      return {
        readable: true,
        content,
        recipient: args.recipientEmail,
        ticketNumber: ticket?.ticketNumber ?? null,
        replyClass: args.replyClass,
      };
    }),
  );
}
