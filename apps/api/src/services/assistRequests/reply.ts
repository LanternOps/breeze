import type { AssistReply, AssistRequestSummary } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq, exists, inArray, isNull, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { assistRequests, ticketAttachments, ticketComments, tickets } from '../../db/schema';
import { sqlUuidArray } from '../../db/sqlValues';
import { emitTicketEvent, type TicketEventInput } from '../ticketEvents';
import { touchTicketForPublicReply } from '../ticketReplyActivity';
import { isMergedTombstone } from '../ticketMerge/errors';
import { owned, lockOwnedRequest, lookupTicket, movedRequest } from './ownedTicket';
import { changeTicketStatus, TicketServiceError, type PendingTicketCreateAudit, writeRequesterRepliedOutbox, writeTicketCommentedOutbox } from '../ticketService';
import { assistDeviceBinding, ownedRequestConditions, readAssistDeviceBinding, type RequestDevice, type RequestPrincipal } from './access';
import { insertAssistRequest, lockRequestNonce } from './create';
import { assistDisplayName, assistTicketActor } from './displayName';
import { getOwnedRequestSummary } from './list';
import { readAssistPresenceHolder } from './presence';

export async function readAssistRequest(device: RequestDevice, principal: RequestPrincipal, id: string, through: string,
  inHelper: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()) {
  const ticketId = await inHelper(() => lookupTicket(device, principal, id));
  if (!ticketId) return null;
  const result = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const activeTicket = db.select({ id: tickets.id }).from(tickets)
      .where(and(eq(tickets.id, ticketId), eq(tickets.orgId, device.orgId),
        isNull(tickets.deletedAt), isNull(tickets.mergedIntoTicketId)));
    const [row] = await db.update(assistRequests).set({
      readSeq: sql`greatest(${assistRequests.readSeq}, least(${through}::bigint, ${assistRequests.staffActivitySeq}))`,
    }).where(and(owned(device, principal, id), eq(assistRequests.ticketId, ticketId),
      isNull(assistRequests.foldedIntoRequestId), exists(activeTicket), exists(assistDeviceBinding(device)))).returning({ seq: assistRequests.readSeq });
    return row ? { readSeq: row.seq.toString() } : 'resolve-fold' as const;
  }));
  if (result !== 'resolve-fold') return result;
  return inHelper(async () => {
    if (!await readAssistDeviceBinding(device, false)) return null;
    return movedRequest(device, principal, id);
  });
}

type ReplyBody = { comment: { id: string } } | { request: AssistRequestSummary } | { code: 'attachments_unavailable' | 'nonce_conflict' | 'service_management_off' };
type ReplyResult = { status: 200 | 201 | 400 | 409; body: ReplyBody; audit?: PendingTicketCreateAudit; event?: TicketEventInput };

type UploadSource = Pick<typeof assistRequests.$inferSelect, 'id' | 'orgId' | 'ticketId'>;

export function pendingReplyAttachments(ids: string[], source: UploadSource) {
  return and(
    sql`${ticketAttachments.id} = ANY(${sqlUuidArray(ids)})`,
    eq(ticketAttachments.assistRequestId, source.id),
    eq(ticketAttachments.ticketId, source.ticketId),
    eq(ticketAttachments.orgId, source.orgId),
    isNull(ticketAttachments.commentId),
  )!;
}

class AttachmentsUnavailable extends Error {}

async function insertReplyComment(
  source: UploadSource, ticket: { id: string; partnerId: string | null }, principal: RequestPrincipal, input: AssistReply,
) {
  const ticketId = ticket.id;
  const orgId = source.orgId;
  const [comment] = await db.insert(ticketComments).values({
    channel: 'assist', authorRole: 'requester',
    ticketId, authorName: assistDisplayName(principal.displayUsername), authorType: 'assist', isPublic: true,
    originPrincipalKind: 'user', content: input.body, clientNonce: input.clientNonce,
  }).returning({ id: ticketComments.id });
  if (!comment) throw new Error('Assist reply insert returned no comment');
  await touchTicketForPublicReply(db, ticketId);
  if (input.attachmentIds.length) {
    // A continuation claims from its source ticket and publishes on its own comment.
    const claimed = await db.update(ticketAttachments).set({ ticketId, commentId: comment.id, attachedAt: sql`now()` })
      .where(pendingReplyAttachments(input.attachmentIds, source)).returning({ id: ticketAttachments.id });
    if (claimed.length !== input.attachmentIds.length) throw new AttachmentsUnavailable();
  }
  await writeTicketCommentedOutbox({ ticketId, orgId, commentId: comment.id, isPublic: true,
    originPrincipalKind: 'user', originPrincipalId: null });
  const event: TicketEventInput = { type: 'ticket.commented', ticketId, orgId, partnerId: ticket.partnerId,
    actorUserId: null, payload: { commentId: comment.id, inbound: true, isPublic: true } };
  return { comment, event };
}

async function writeReply(
  device: RequestDevice, principal: RequestPrincipal, id: string, ticketId: string, input: AssistReply, liveUserId: string | null,
): Promise<ReplyResult | { continuationId: string | null } | null> {
  if (!await readAssistDeviceBinding(device, true)) return null;
  const locked = await lockOwnedRequest(device, principal, id, ticketId);
  if (!locked) return null;
  const { ticket, row } = locked;
  if (isMergedTombstone(ticket)) return row.foldedIntoRequestId ? { continuationId: null } : null;
  if (row.foldedIntoRequestId) return { continuationId: row.foldedIntoRequestId };
  const byNonce = and(eq(ticketComments.ticketId, ticket.id), eq(ticketComments.clientNonce, input.clientNonce),
    eq(ticketComments.authorType, 'assist'));
  const existing = async () => {
    const [comment] = await db.select({ id: ticketComments.id }).from(ticketComments).where(byNonce).limit(1);
    return comment && { status: 200 as const, body: { comment } };
  };
  const first = await existing();
  if (first) return first;

  if (ticket.status === 'closed') {
    if (await lockRequestNonce(device, principal, input.clientNonce)) {
      return { status: 409, body: { code: 'nonce_conflict' } };
    }
    try {
      return await withDbTransaction(async () => {
        const subject = input.body ? undefined : (await getOwnedRequestSummary(device, principal, id))?.subject;
        const continuation = await insertAssistRequest(device, principal, {
          entryPoint: 'form', text: input.body, subject, blocking: row.blocking, wantsPerson: row.wantsPerson,
          clientNonce: input.clientNonce,
        }, ticket.id);
        await db.update(assistRequests).set({ foldedIntoRequestId: continuation.request.id }).where(owned(device, principal, id));
        let request = continuation.request;
        let commentId: string | null = null;
        let event: TicketEventInput | undefined;
        if (input.attachmentIds.length) {
          const posted = await insertReplyComment(row, { id: continuation.ticketId, partnerId: ticket.partnerId },
            principal, { ...input, body: '' });
          commentId = posted.comment.id;
          event = posted.event;
          const summary = await getOwnedRequestSummary(device, principal, request.id);
          if (!summary) throw new Error('Created Assist continuation is missing');
          request = summary;
        }
        await writeRequesterRepliedOutbox({
          orgId: row.orgId, ticketId: continuation.ticketId, commentId,
          previousTicketId: ticket.id, channel: 'assist', liveUserId,
        });
        return { status: 201 as const, body: { request }, audit: continuation.audit, event };
      });
    } catch (error) {
      if (error instanceof TicketServiceError && error.code === 'service_management_off') {
        return { status: 409, body: { code: 'service_management_off' } };
      }
      if (isPgUniqueViolation(error, 'assist_requests_nonce_uq')) return { status: 409, body: { code: 'nonce_conflict' } };
      throw error;
    }
  }

  let posted: Awaited<ReturnType<typeof insertReplyComment>>;
  try {
    posted = await withDbTransaction(async () => {
      const reply = await insertReplyComment(row, ticket, principal, input);
      await writeRequesterRepliedOutbox({
        orgId: row.orgId, ticketId: ticket.id, commentId: reply.comment.id,
        previousTicketId: null, channel: 'assist', liveUserId,
      });
      return reply;
    });
  } catch (error) {
    if (!isPgUniqueViolation(error, 'ticket_comments_client_nonce_uq')) throw error;
    const replay = await existing();
    if (replay) return replay;
    throw error;
  }
  if (ticket.status === 'resolved') {
    await changeTicketStatus(ticketId, { status: 'open' }, {}, assistTicketActor(principal.displayUsername));
  }
  return { status: 201, body: { comment: posted.comment }, event: posted.event };
}

/** Closed continuations retain comments on the source. A merge moves them and records the original ticket ID. */
async function replayFoldedComment(device: RequestDevice, principal: RequestPrincipal, id: string, nonce: string) {
  const scope = ownedRequestConditions(device, principal);
  const visibleTickets = db.select({ id: assistRequests.ticketId }).from(assistRequests)
    .innerJoin(tickets, eq(tickets.id, assistRequests.ticketId))
    .where(and(scope, isNull(tickets.deletedAt)));
  const [comment] = await db.select({ id: ticketComments.id }).from(assistRequests)
    .innerJoin(ticketComments, or(and(eq(ticketComments.ticketId, assistRequests.ticketId), isNull(ticketComments.mergedFromTicketId)),
      eq(ticketComments.mergedFromTicketId, assistRequests.ticketId)))
    .where(and(scope, eq(assistRequests.id, id), eq(ticketComments.clientNonce, nonce),
      eq(ticketComments.authorType, 'assist'), inArray(ticketComments.ticketId, visibleTickets))).limit(1);
  return comment ? { status: 200 as const, body: { comment } } : null;
}

export async function replyToAssistRequest(device: RequestDevice, principal: RequestPrincipal, id: string, input: AssistReply,
  inHelper: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()) {
  const ticketId = await inHelper(() => lookupTicket(device, principal, id));
  if (!ticketId) return null;
  const holder = await readAssistPresenceHolder(ticketId);
  const liveUserId = holder?.userId ?? null;
  let result: Awaited<ReturnType<typeof writeReply>>;
  try {
    result = await runOutsideDbContext(() => withSystemDbAccessContext(() => writeReply(device, principal, id, ticketId, input, liveUserId)));
  } catch (error) {
    if (error instanceof AttachmentsUnavailable) return { status: 400 as const, body: { code: 'attachments_unavailable' as const } };
    throw error;
  }
  if (!result) return null;
  if ('continuationId' in result) {
    return inHelper(async () => {
      const moved = await movedRequest(device, principal, id);
      if (!moved) return null;
      const comment = await replayFoldedComment(device, principal, id, input.clientNonce);
      if (comment) return comment;
      if (result.continuationId) {
        const [continuation] = await db.select({ id: assistRequests.id }).from(assistRequests)
          .where(and(owned(device, principal, result.continuationId), eq(assistRequests.clientNonce, input.clientNonce)));
        if (continuation) {
          const request = await getOwnedRequestSummary(device, principal, continuation.id);
          if (request) return { status: 200 as const, body: { request } };
        }
      }
      return { status: 409 as const, body: moved };
    });
  }
  await result.audit?.publish?.();
  if (result.event) await emitTicketEvent(result.event);
  return { status: result.status, body: result.body };
}
