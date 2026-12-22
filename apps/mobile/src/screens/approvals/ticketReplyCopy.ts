/**
 * Pure copy and gating for the AI reply card (W07 #4176). The server sends the
 * exact text only while it still matches the digest the approval pinned
 * (`GET /approvals/:id/ticket-reply`); anything else arrives as unreadable and
 * Approve stays off. The text is read-only here: edits happen on the web.
 */
export type TicketReplyDetailDto =
  | {
      readable: true;
      content: string;
      recipient: string;
      ticketNumber: string | null;
      replyClass: string;
    }
  | { readable: false };

export const TICKET_REPLY_TITLE = 'AI reply to the customer';
export const TICKET_REPLY_EDIT_NOTE = 'Edit on the web to change the text.';
export const TICKET_REPLY_UNREADABLE =
  'This reply changed after it was offered. Open the ticket on the web to review it.';

export function ticketReplyRecipientLine(detail: { recipient: string }): string {
  return `To: ${detail.recipient}`;
}

/** Approve is allowed only once the readable text has loaded. */
export function canApproveTicketReply(detail: TicketReplyDetailDto | null | undefined): boolean {
  return detail?.readable === true;
}
