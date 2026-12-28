import type { TicketAuthorRole } from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { ticketComments, tickets } from '../../db/schema';
import { noteAssistStaffActivity } from '../assistRequests/activity';
import { announceCustomerComment, writeRequesterRepliedOutbox } from '../ticketService';
import { lockTicketForWrite } from '../ticketRowLock';
import { touchTicketForPublicReply } from '../ticketReplyActivity';
import { assertTicketNotMerged } from '../ticketMerge/errors';

export function emailAuthorRole(input: {
  ticket: { submittedBy: string | null; requesterContactId: string | null };
  senderPortalUserId: string | null;
  senderContactId: string | null;
  fromEmail?: string;
  technicianEmail?: string;
}): TicketAuthorRole {
  const { ticket, senderPortalUserId, senderContactId } = input;
  if ((senderPortalUserId != null && senderPortalUserId === ticket.submittedBy)
    || (senderContactId != null && senderContactId === ticket.requesterContactId)) return 'requester';

  const from = input.fromEmail?.trim().toLowerCase();
  return from && from === input.technicianEmail?.trim().toLowerCase() ? 'technician' : 'participant';
}

export interface EmailCommentInput {
  ticketId: string;
  authorRole: TicketAuthorRole;
  senderPortalUserId?: string | null;
  authorName: string; // stored portal-user name preferred over spoofable display name — caller resolves
  content: string;
  /**
   * #4176 W05 (W00 C5): the contact the AUTHENTICATED sender matched, through
   * a read-only match (never created here). Only the inbound pipeline's
   * verified-reply path passes it; every other caller leaves it null. An
   * identity stamp, not trust: ticketWorkRequester.ts decides what it means.
   */
  senderContactId?: string | null;
  /**
   * Default true. False only for a comment written in the same pipeline step
   * that already emitted `ticket.created` (the carrier comment for a new
   * ticket's email attachments, #6688) — a second event would re-notify, and
   * a second outbox row would announce the carrier note as a reply.
   */
  emitEvent?: boolean;
  /** Only inbound replies opt in. Linking an existing email does not announce a new reply. */
  announceRequesterReply?: boolean;
}

// Shared email-authored comment semantics. Inserted directly (NOT via addTicketComment,
// which forces authorType:'internal' / user_id=actor). Precondition per caller: either
// system scope (inbound pipeline — breeze_user_isolation_insert's user_id-NULL branch),
// or partner scope where the email-authored INSERT policy applies
// (breeze_ticket_parent_email_insert, 2026-08-23 — user_id NULL + author_type 'email'
// on an org-accessible ticket; a resolved sender's portal_user_id path is also covered
// by breeze_ticket_parent_portal_insert). Email-sourced comments are ALWAYS public
// (spec §4: email can never create an internal note).
export async function insertEmailAuthoredComment(input: EmailCommentInput): Promise<{ commentId: string }> {
  const { ticketId, senderPortalUserId, senderContactId, authorName, content, emitEvent = true } = input;

  // #8972 W0: ticket row lock before the comment. A ticket this context
  // cannot lock leaves the INSERT to answer exactly as before (RLS / FK).
  // #8972 W1: a merged tombstone is read-only (409 TICKET_MERGED), checked under the lock.
  assertTicketNotMerged(await lockTicketForWrite(db, ticketId));
  const inserted = await db.insert(ticketComments).values({
    channel: 'email', authorRole: input.authorRole,
    ticketId,
    userId: null,
    portalUserId: senderPortalUserId ?? null,
    senderContactId: senderContactId ?? null,
    authorName,
    authorType: 'email',
    commentType: 'comment',
    content,
    isPublic: true,
    oldValue: null,
    newValue: null
  }).returning();
  const comment = inserted[0];
  if (!comment) throw new Error('failed to insert inbound comment');
  await touchTicketForPublicReply(db, ticketId);
  await noteAssistStaffActivity(db, ticketId);
  if (!emitEvent) return { commentId: comment.id };

  // #8326 / #4176 W02 — the customer-comment pair the portal reply raises too:
  // the queue event marked inbound (the notify worker's `isPublic && !inbound`
  // guard never echoes the email back to its sender, which would loop mail) and
  // the `ticket.commented` outbox row, so AI triage, webhooks and automations see
  // a customer's emailed reply (and a public email linked from the Outlook
  // add-in) like any other comment. The outbox row runs on the ambient `db`, so
  // it commits or rolls back with the comment — and with the reopen's
  // `ticket.status_changed` row, which the inbound pipeline writes in the same
  // transaction. The queue event is enqueued at once and is not transactional.
  // The org is read off the ticket row. The origin is the stored
  // row's (`user`, no principal), the same value the Partner API feed returns.
  const [ticket] = await db
    .select({ orgId: tickets.orgId })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1);
  if (!ticket) throw new Error('failed to resolve the ticket of an inbound comment');
  await announceCustomerComment({
    ticketId,
    orgId: ticket.orgId,
    partnerId: null,
    commentId: comment.id,
    originPrincipalKind: comment.originPrincipalKind,
    originPrincipalId: comment.originPrincipalId,
  });
  if (input.announceRequesterReply) {
    await writeRequesterRepliedOutbox({
      orgId: ticket.orgId, ticketId, commentId: comment.id,
      previousTicketId: null, channel: 'email', liveUserId: null,
    });
  }

  return { commentId: comment.id };
}
