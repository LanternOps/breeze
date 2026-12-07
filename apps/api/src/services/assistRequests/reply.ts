import type { AssistReply, AssistRequestSummary } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq, exists, inArray, isNull, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { assistRequests, ticketComments, tickets } from '../../db/schema';
import { emitTicketEvent, type TicketEventInput } from '../ticketEvents';
import { isMergedTombstone } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { changeTicketStatus, TicketServiceError, type PendingTicketCreateAudit, writeTicketCommentedOutbox } from '../ticketService';
import { assistDeviceBinding, ownedRequestConditions, readAssistDeviceBinding, resolveOwnedRequestHead, type RequestDevice, type RequestPrincipal } from './access';
import { insertAssistRequest, lockRequestNonce } from './create';
import { assistDisplayName, assistTicketActor } from './displayName';
import { getOwnedRequestSummary } from './list';

function owned(device: RequestDevice, principal: RequestPrincipal, id: string) {
  return and(ownedRequestConditions(device, principal), eq(assistRequests.id, id));
}

async function lookupTicket(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const [row] = await db.select({ ticketId: assistRequests.ticketId }).from(assistRequests)
    .where(owned(device, principal, id)).limit(1);
  return row?.ticketId;
}

async function lockOwnedRequest(device: RequestDevice, principal: RequestPrincipal, id: string, ticketId: string) {
  const ticket = await lockTicketForWrite(db, ticketId);
  if (!ticket || ticket.deletedAt || ticket.orgId !== device.orgId) return null;
  const [row] = await db.select().from(assistRequests)
    .where(and(owned(device, principal, id), eq(assistRequests.ticketId, ticketId))).for('update');
  return row && { ticket, row };
}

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

async function movedRequest(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const head = await resolveOwnedRequestHead(device, principal, id);
  if (!head || head === id) return null;
  const request = await getOwnedRequestSummary(device, principal, head);
  return request && { code: 'request_moved' as const, request };
}

type ReplyBody = { comment: { id: string } } | { request: AssistRequestSummary } | { code: 'attachments_unavailable' | 'nonce_conflict' | 'service_management_off' };
type ReplyResult = { status: 200 | 201 | 400 | 409; body: ReplyBody; audit?: PendingTicketCreateAudit; event?: TicketEventInput };

async function writeReply(
  device: RequestDevice, principal: RequestPrincipal, id: string, ticketId: string, input: AssistReply,
): Promise<ReplyResult | { continuationId: string | null } | null> {
  if (!await readAssistDeviceBinding(device, true)) return null;
  const locked = await lockOwnedRequest(device, principal, id, ticketId);
  if (!locked) return null;
  const { ticket, row } = locked;
  if (isMergedTombstone(ticket)) return row.foldedIntoRequestId ? { continuationId: null } : null;
  if (row.foldedIntoRequestId) return { continuationId: row.foldedIntoRequestId };
  if (input.attachmentIds.length) return { status: 400, body: { code: 'attachments_unavailable' } };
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
      const { request, audit } = await withDbTransaction(async () => {
        const continuation = await insertAssistRequest(device, principal, {
          entryPoint: 'form', text: input.body, blocking: row.blocking, wantsPerson: row.wantsPerson, clientNonce: input.clientNonce,
        }, ticket.id);
        await db.update(assistRequests).set({ foldedIntoRequestId: continuation.request.id }).where(owned(device, principal, id));
        return continuation;
      });
      return { status: 201, body: { request }, audit };
    } catch (error) {
      if (error instanceof TicketServiceError && error.code === 'service_management_off') {
        return { status: 409, body: { code: 'service_management_off' } };
      }
      if (isPgUniqueViolation(error, 'assist_requests_nonce_uq')) return { status: 409, body: { code: 'nonce_conflict' } };
      throw error;
    }
  }

  const actor = assistTicketActor(principal.displayUsername);
  let comment: { id: string } | undefined;
  try {
    [comment] = await withDbTransaction(() => db.insert(ticketComments).values({
      ticketId, authorName: assistDisplayName(principal.displayUsername), authorType: 'assist', isPublic: true, originPrincipalKind: 'user',
      content: input.body, clientNonce: input.clientNonce,
    }).returning({ id: ticketComments.id }));
  } catch (error) {
    if (!isPgUniqueViolation(error, 'ticket_comments_client_nonce_uq')) throw error;
    const replay = await existing();
    if (replay) return replay;
    throw error;
  }
  if (!comment) throw new Error('Assist reply insert returned no comment');
  await writeTicketCommentedOutbox({ ticketId, orgId: ticket.orgId, commentId: comment.id, isPublic: true,
    originPrincipalKind: 'user', originPrincipalId: null });
  if (ticket.status === 'resolved') await changeTicketStatus(ticketId, { status: 'open' }, {}, actor);
  return { status: 201, body: { comment }, event: { type: 'ticket.commented', ticketId, orgId: ticket.orgId,
    partnerId: ticket.partnerId, actorUserId: null, payload: { commentId: comment.id, inbound: true, isPublic: true } } };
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
  const result = await runOutsideDbContext(() => withSystemDbAccessContext(() => writeReply(device, principal, id, ticketId, input)));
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
