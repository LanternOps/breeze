/**
 * AI-run helpdesk loop W07 (#4176, W00 C8/C10): the email for a published AI
 * reply. The notify worker recognises it by `aiReplyIntentId` on the
 * `ticket.commented` payload and calls this instead of the ordinary requester
 * notification.
 *
 * - The recipient is the intent's PINNED recipient, never the lane default,
 *   and it is re-checked against `customerReplyRecipient`: a mismatch, or a
 *   connected Microsoft 365 mailbox whose recipients are not pinned, withholds
 *   the email (audit row, an in-app notice to the assignee, a Sentry message).
 *   The reply is still in the portal.
 * - The intent must be `completed`: the release handler's transaction has
 *   committed. The event is queued from inside that transaction, so an
 *   `executing` intent throws for a BullMQ retry (3 attempts, ~6 s), and the
 *   email never goes out for a reply that rolled back.
 * - Notice mode (the partner's default): the template notice plus a locked,
 *   escaped disclosure block that a custom partner template cannot remove.
 *   The comment text is never read on this path.
 * - Text mode (`fullMessageReply`): the published text is rendered before the
 *   button, like any other public reply (email-first replies W1), and it
 *   already ends with the disclosure line. An AI reply still never uses the
 *   connected-mailbox lane (`aiReplyChannelHold`).
 */
import { AI_REPLY_DISCLOSURE_SEPARATOR, TICKET_REPLY_INTENT_ACTION, type TicketReplyIntentArguments } from '@breeze/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { actionIntents } from '../db/schema/actionIntents';
import { ticketComments, tickets } from '../db/schema/portal';
import { createAuditLog } from '../services/auditService';
import { escapeHtml } from '../services/emailLayout';
import { captureMessage } from '../services/sentry';
import { aiReplyChannelHold, customerReplyRecipient } from '../services/ticketMailbox/customerReplyRecipient';
import { loadAiReplyDisclosure } from '../services/ticketReply/disclosure';
import { createNotification } from '../services/userNotifications';

type TicketRow = typeof tickets.$inferSelect;

export interface AiReplyMailDeps {
  getTicket: (ticketId: string) => Promise<TicketRow | null>;
  compose: (
    ticket: TicketRow,
    opts: { bodyBeforeCta?: string; replyText?: string },
  ) => Promise<{ html: string; subject: string; replyTo: string | undefined; fullMessageReply: boolean; partnerName: string | null }>;
  threadingHeaders: (ticketId: string, commentId: string) => Record<string, string> | undefined;
}

export interface AiReplyMailEvent {
  ticketId: string;
  orgId: string;
  payload: { commentId: string; aiReplyIntentId?: string };
}

export interface AiReplyEmailPayload {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
  purpose: 'ticket.customer_notification';
  trigger: 'internal';
  partnerId: string | null;
  partnerName: string | null;
  aiReply: true;
}

/** The locked disclosure block: "**AI assistant** · <the partner's sentence>", escaped. */
export function aiReplyDisclosureEmailHtml(disclosureLine: string): string {
  const at = disclosureLine.indexOf(AI_REPLY_DISCLOSURE_SEPARATOR);
  const prefix = at > 0 ? disclosureLine.slice(0, at) : disclosureLine;
  const rest = at > 0 ? disclosureLine.slice(at + AI_REPLY_DISCLOSURE_SEPARATOR.length) : '';
  return `<p data-breeze-ai-disclosure="1" style="margin:16px 0;padding:8px 12px;border-left:3px solid #6b7280;color:#374151;font-size:13px;">`
    + `<strong>${escapeHtml(prefix)}</strong>${rest ? ` &middot; ${escapeHtml(rest)}` : ''}</p>`;
}

async function withhold(
  event: AiReplyMailEvent,
  ticket: TicketRow,
  intentId: string,
  reason: 'recipient_changed' | 'channel_unpinned',
): Promise<[]> {
  await createAuditLog({
    orgId: ticket.orgId,
    actorId: intentId,
    actorType: 'system',
    initiatedBy: 'automation',
    action: 'ticket.ai_reply.email_withheld',
    resourceType: 'ticket',
    resourceId: ticket.id,
    details: { intentId, reason },
    result: 'denied',
  });
  if (ticket.assignedTo) {
    await createNotification({
      userId: ticket.assignedTo,
      orgId: ticket.orgId,
      type: 'ticket',
      priority: 'normal',
      title: 'An AI reply is in the portal but was not emailed',
      message: ticket.subject,
      link: `/tickets#${ticket.internalNumber ?? ticket.id}`,
      dedupeKey: `ticket:${ticket.id}:ai_reply_withheld:${intentId}`,
    });
  }
  captureMessage('[TicketNotify] AI reply email withheld', { eventCode: 'ticket_ai_reply_email_withheld', level: 'warning' });
  return [];
}

export async function collectAiReplyEmail(event: AiReplyMailEvent, deps: AiReplyMailDeps): Promise<AiReplyEmailPayload[]> {
  const intentId = event.payload.aiReplyIntentId;
  if (!intentId) return [];

  const [intent] = await db
    .select({ id: actionIntents.id, status: actionIntents.status, arguments: actionIntents.arguments })
    .from(actionIntents)
    .where(and(
      eq(actionIntents.id, intentId),
      eq(actionIntents.orgId, event.orgId),
      eq(actionIntents.actionName, TICKET_REPLY_INTENT_ACTION),
    ))
    .limit(1);
  if (!intent) throw new Error(`AI reply intent not visible yet: ${intentId}`);
  if (intent.status === 'executing' || intent.status === 'approved') {
    throw new Error(`AI reply release not committed yet: ${intentId}`);
  }
  if (intent.status !== 'completed') {
    console.warn('[TicketNotify] AI reply intent did not complete; no email', { intentId, status: intent.status });
    return [];
  }
  const args = intent.arguments as unknown as TicketReplyIntentArguments;
  if (String(args.ticketId).toLowerCase() !== event.ticketId.toLowerCase()) {
    captureMessage('[TicketNotify] AI reply intent names another ticket; no email', { eventCode: 'ticket_ai_reply_intent_mismatch', level: 'error' });
    return [];
  }

  const ticket = await deps.getTicket(event.ticketId);
  if (!ticket) throw new Error(`Ticket not found (likely uncommitted): ${event.ticketId}`);
  if (ticket.orgId !== event.orgId || ticket.deletedAt) return [];

  const to = args.recipientEmail;
  if ((await customerReplyRecipient(ticket)) !== to) return withhold(event, ticket, intentId, 'recipient_changed');
  if (await aiReplyChannelHold(ticket)) return withhold(event, ticket, intentId, 'channel_unpinned');

  const disclosure = await loadAiReplyDisclosure(ticket.orgId);
  const probe = await deps.compose(ticket, {});
  let composed = probe;
  let html: string;
  if (probe.fullMessageReply) {
    // Text mode: the published text, which ends with its disclosure line.
    const [comment] = await db
      .select({ content: ticketComments.content })
      .from(ticketComments)
      .where(and(
        eq(ticketComments.replyIntentId, intentId),
        eq(ticketComments.ticketId, ticket.id),
        isNull(ticketComments.deletedAt),
      ))
      .limit(1);
    if (!comment) return [];
    composed = await deps.compose(ticket, { replyText: comment.content });
    html = composed.html;
  } else {
    if (!disclosure) throw new Error(`AI reply disclosure unavailable for org ${ticket.orgId}`);
    composed = await deps.compose(ticket, { bodyBeforeCta: aiReplyDisclosureEmailHtml(disclosure.disclosureLine) });
    html = composed.html;
  }

  return [{
    to,
    subject: composed.subject,
    html,
    replyTo: composed.replyTo,
    headers: deps.threadingHeaders(ticket.id, event.payload.commentId),
    purpose: 'ticket.customer_notification',
    trigger: 'internal',
    partnerId: ticket.partnerId ?? null,
    partnerName: composed.partnerName,
    aiReply: true,
  }];
}
