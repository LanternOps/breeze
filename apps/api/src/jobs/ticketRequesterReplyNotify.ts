import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { REQUESTER_REPLY_PUSH_MIN_APP_VERSION } from '@breeze/shared';
import { DEFAULT_PROMPT_LOCALE, renderPromptMessage } from '@breeze/shared/promptCatalog';
import { db } from '../db';
import { ticketComments } from '../db/schema';
import { buildTicketPush } from '../services/expoPush';
import { PERMISSIONS } from '../services/permissions';
import { requesterReplyDedupePrefix } from '../services/requesterReplyNotifications';
import type { TicketEvent } from '../services/ticketEvents';
import {
  assertSamePartner, isEligibleTicketRecipient, loadTicketPushPrefs, loadUserCandidate, type PendingPush,
} from '../services/ticketPush';
import { createNotification } from '../services/userNotifications';
import { resolveUsersWithPermissionForOrg } from '../services/usersWithPermission';
import { getOrgName, getTicket, resolveCurrentTicketPartner } from './ticketNotificationLookups';

export const REQUESTER_REPLY_FALLBACK_CAP = 25;

async function lastStaffUser(ticketId: string) {
  const [row] = await db.select({ userId: ticketComments.userId }).from(ticketComments)
    .where(and(
      eq(ticketComments.ticketId, ticketId),
      eq(ticketComments.isPublic, true),
      // A reply, not a status/assignment/time feed row the same user produced.
      eq(ticketComments.commentType, 'comment'),
      isNull(ticketComments.deletedAt),
      isNotNull(ticketComments.userId),
    ))
    .orderBy(desc(ticketComments.createdAt), desc(ticketComments.id))
    .limit(1);
  return row?.userId ?? null;
}

async function replyAuthor(ticketId: string, commentId: string | null) {
  if (!commentId) return null;
  const [row] = await db.select({ authorName: ticketComments.authorName }).from(ticketComments)
    .where(and(eq(ticketComments.ticketId, ticketId), eq(ticketComments.id, commentId)))
    .limit(1);
  return row?.authorName?.trim() || null;
}

function bellTitle(name: string | null, label: string): string {
  const key = name ? 'ticket.requesterReply.named' : 'ticket.requesterReply.anonymous';
  const render = (value: string) => renderPromptMessage('common', key, DEFAULT_PROMPT_LOCALE, { name: value, label });
  // Both the stored name and the entire notification title can be 255 characters.
  const available = 255 - Array.from(render('')).length;
  return render(Array.from(name ?? '').slice(0, available).join(''));
}

/** Called in the worker's system transaction. The worker snapshots presence before opening it. */
export async function collectRequesterReplyNotifications(
  event: Extract<TicketEvent, { type: 'ticket.requester_replied' }>,
  eventId: string,
  opts: { presenceHolderUserId?: string | null } = {},
): Promise<{ pushes: PendingPush[] }> {
  const pushes: PendingPush[] = [];
  const ticket = await getTicket(event.ticketId);
  if (!ticket) throw new Error(`Ticket not found for requester reply: ${event.ticketId}`);
  if (ticket.deletedAt) return { pushes };
  const partnerId = await resolveCurrentTicketPartner(ticket, event.partnerId);
  if (!partnerId) {
    console.warn('[TicketRequesterReplyNotify] No partner for ticket', { ticketId: ticket.id, orgId: ticket.orgId });
    return { pushes };
  }

  const { id: ticketId, orgId, deviceId, internalNumber } = ticket;
  const { commentId, liveUserId, previousTicketId } = event.payload;
  const recipients = new Set<string>();
  const checked = new Set<string>();
  const consider = async (userId: string | null | undefined) => {
    if (!userId || checked.has(userId)) return;
    checked.add(userId);
    const candidate = await loadUserCandidate(userId);
    if (!candidate || !assertSamePartner(candidate, partnerId, { ticketId })) return;
    // The cached path reads Redis version keys while the transaction is open.
    if (await isEligibleTicketRecipient(candidate, partnerId, orgId, deviceId, { bypassCache: true })) {
      recipients.add(userId);
    }
  };

  await consider(ticket.assignedTo);
  await consider(liveUserId);
  // An eligible viewer counts as coverage even when neither primary recipient is eligible.
  await consider(opts.presenceHolderUserId);
  if (!recipients.size) {
    const staff = await lastStaffUser(ticketId);
    await consider(staff);
    if (!ticket.assignedTo && !staff && previousTicketId) {
      const previous = await getTicket(previousTicketId);
      if (previous && !previous.deletedAt) {
        await consider(previous.assignedTo);
        if (!recipients.size) await consider(await lastStaffUser(previousTicketId));
      }
    }
  }

  const bellOnly = !recipients.size;
  if (bellOnly) {
    const managers = await resolveUsersWithPermissionForOrg(orgId, PERMISSIONS.TICKETS_MANAGE);
    for (const id of managers.sort()) {
      await consider(id);
      if (recipients.size === REQUESTER_REPLY_FALLBACK_CAP) break;
    }
  }
  if (opts.presenceHolderUserId) recipients.delete(opts.presenceHolderUserId);
  if (!recipients.size) return { pushes };

  const authorName = await replyAuthor(ticketId, commentId);
  const title = bellTitle(authorName, internalNumber ?? ticket.ticketNumber ?? ticketId);
  let orgName: string | undefined;
  for (const userId of recipients) {
    const id = await createNotification({
      userId, orgId, type: 'ticket', priority: 'normal', title, message: null,
      link: `/tickets#${internalNumber ?? ticketId}`,
      dedupeKey: `${requesterReplyDedupePrefix(ticketId)}${eventId}:${userId}`,
      metadata: { reason: 'requester_reply', ticketId, commentId },
    });
    if (id === null || bellOnly || !(await loadTicketPushPrefs(userId)).repliesEnabled) continue;
    orgName ??= await getOrgName(orgId);
    pushes.push({
      userId,
      spec: buildTicketPush({ ticketId, reason: 'requester_reply', authorName, commentId, internalNumber, orgName }),
      minAppVersion: REQUESTER_REPLY_PUSH_MIN_APP_VERSION,
      budget: 'reply',
    });
  }
  return { pushes };
}
