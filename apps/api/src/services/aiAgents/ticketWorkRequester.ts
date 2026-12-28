/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): is this ticket comment
 * the verified requester's own? Only such a comment (or a technician) may
 * continue a `ticket_work` run (W00 C7). A Cc'd participant, a staff member,
 * an auto-created contact or an unauthenticated sender never does.
 *
 * Decided from server-stamped identity only:
 *  - a portal comment's `portal_user_id` (from the signed-in session);
 *  - an emailed comment's `sender_contact_id` (W00 C5: stamped at intake only
 *    for an authenticated sender, through a read-only contact match).
 * The ticket itself must have a verified requester (`isVerifiedRequester`,
 * W00 C6). The contact-origin rule was already applied when the ticket was
 * created (an unconfirmed email-created contact gives `created_contact`), so
 * this module adds no origin check of its own.
 */
import { and, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { portalUsers, ticketComments, tickets } from '../../db/schema';
import { isVerifiedRequester } from './ticketWorkAdmission';

/** Human-family origin (the same value the triage subscriber verifies). */
const HUMAN_ORIGIN_KIND = 'user';

export type RequesterCommentFacts = {
  comment: {
    originPrincipalKind: string;
    authorType: string | null;
    agentRunId: string | null;
    isPublic: boolean;
    deletedAt: Date | null;
    userId: string | null;
    portalUserId: string | null;
    senderContactId: string | null;
    /** `portal_users.contact_id` of `comment.portalUserId`. */
    portalUserContactId: string | null;
  };
  ticket: { requesterVerification: string | null; submittedBy: string | null; requesterContactId: string | null };
};

/**
 * Pure. True only for a public, human, non-staff, live comment whose stamped
 * identity IS the ticket's verified requester:
 *  - the comment's portal user submitted the ticket, or is the requester
 *    contact's portal login. For a portal comment the session stamped it; an
 *    emailed comment's portal user counts only when its contact stamp is that
 *    portal user's own contact (both identities agree);
 *  - or the emailed comment's contact stamp is the ticket's requester contact.
 */
export function isRequesterComment(f: RequesterCommentFacts): boolean {
  const { comment, ticket } = f;
  if (!isVerifiedRequester(ticket)) return false;
  if (comment.originPrincipalKind !== HUMAN_ORIGIN_KIND) return false;
  if (comment.agentRunId !== null) return false;
  if (!comment.isPublic || comment.deletedAt !== null) return false;
  // A staff author is never the requester.
  if (comment.userId !== null) return false;

  if (comment.portalUserId !== null) {
    const stampedBySession = comment.authorType === 'portal';
    const stampsAgree = comment.senderContactId !== null && comment.senderContactId === comment.portalUserContactId;
    if (stampedBySession || stampsAgree) {
      if (ticket.submittedBy !== null && comment.portalUserId === ticket.submittedBy) return true;
      if (comment.portalUserContactId !== null && comment.portalUserContactId === ticket.requesterContactId) return true;
    }
  }
  return comment.senderContactId !== null && comment.senderContactId === ticket.requesterContactId;
}

/**
 * Loads the comment and its ticket by id in one query, pinned to `orgId`
 * through the ticket join (the posture of the triage subscriber's
 * `loadVerifiedHumanComment`): a comment of another ticket, or a ticket now
 * in another org, reads as null. Runs in its own short system context.
 */
export async function loadRequesterCommentFacts(input: {
  orgId: string;
  ticketId: string;
  commentId: string;
}): Promise<RequesterCommentFacts | null> {
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({
      originPrincipalKind: ticketComments.originPrincipalKind,
      authorType: ticketComments.authorType,
      agentRunId: ticketComments.agentRunId,
      isPublic: ticketComments.isPublic,
      deletedAt: ticketComments.deletedAt,
      userId: ticketComments.userId,
      portalUserId: ticketComments.portalUserId,
      senderContactId: ticketComments.senderContactId,
      portalUserContactId: portalUsers.contactId,
      requesterVerification: tickets.requesterVerification,
      submittedBy: tickets.submittedBy,
      requesterContactId: tickets.requesterContactId,
    })
    .from(ticketComments)
    .innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
    .leftJoin(portalUsers, and(eq(portalUsers.id, ticketComments.portalUserId), eq(portalUsers.orgId, tickets.orgId)))
    .where(and(
      eq(ticketComments.id, input.commentId),
      eq(ticketComments.ticketId, input.ticketId),
      eq(tickets.orgId, input.orgId),
    ))
    .limit(1)));
  if (!row) return null;
  return {
    comment: {
      originPrincipalKind: row.originPrincipalKind,
      authorType: row.authorType,
      agentRunId: row.agentRunId,
      isPublic: row.isPublic,
      deletedAt: row.deletedAt,
      userId: row.userId,
      portalUserId: row.portalUserId,
      senderContactId: row.senderContactId,
      portalUserContactId: row.portalUserContactId ?? null,
    },
    ticket: {
      requesterVerification: row.requesterVerification,
      submittedBy: row.submittedBy,
      requesterContactId: row.requesterContactId,
    },
  };
}
