import type { AssistReply, AssistRequestSummary } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { assistRequests, ticketComments, tickets } from '../../db/schema';
import { emitTicketEvent, type TicketEventInput } from '../ticketEvents';
import { isMergedTombstone } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { changeTicketStatus, TicketServiceError, writeTicketCommentedOutbox } from '../ticketService';
import { ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';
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
  if (!ticket || ticket.deletedAt || ticket.orgId !== device.orgId || isMergedTombstone(ticket)) return null;
  const [row] = await db.select().from(assistRequests)
    .where(and(owned(device, principal, id), eq(assistRequests.ticketId, ticketId))).for('update');
  return row && { ticket, row };
}

export async function readAssistRequest(device: RequestDevice, principal: RequestPrincipal, id: string, through: string,
  inHelper: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()) {
  const ticketId = await inHelper(() => lookupTicket(device, principal, id));
  if (!ticketId) return null;
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const locked = await lockOwnedRequest(device, principal, id, ticketId);
    if (!locked) return null;
    const [row] = await db.update(assistRequests).set({
      readSeq: sql`greatest(${assistRequests.readSeq}, least(${through}::bigint, ${assistRequests.staffActivitySeq}))`,
    }).where(owned(device, principal, id)).returning({ seq: assistRequests.readSeq });
    return row && { readSeq: row.seq.toString() };
  }));
}

type ReplyBody = { comment: { id: string } } | { request: AssistRequestSummary } | { code: 'attachments_unavailable' | 'nonce_conflict' | 'service_management_off' };
type ReplyResult = { status: 200 | 201 | 400 | 409; body: ReplyBody; event?: TicketEventInput };

async function writeReply(
  device: RequestDevice, principal: RequestPrincipal, id: string, ticketId: string, input: AssistReply,
): Promise<ReplyResult | null> {
  const locked = await lockOwnedRequest(device, principal, id, ticketId);
  if (!locked) return null;
  const { ticket, row } = locked;
  if (input.attachmentIds.length) return { status: 400, body: { code: 'attachments_unavailable' } };
  const byNonce = and(eq(ticketComments.ticketId, ticket.id), eq(ticketComments.clientNonce, input.clientNonce),
    eq(ticketComments.authorType, 'assist'));
  const existing = async () => {
    const [comment] = await db.select({ id: ticketComments.id }).from(ticketComments).where(byNonce).limit(1);
    return comment && { status: 200 as const, body: { comment } };
  };
  const first = await existing();
  if (first) return first;

  if (row.foldedIntoRequestId) {
    const [continuation] = await db.select({ id: assistRequests.id }).from(assistRequests)
      .where(and(owned(device, principal, row.foldedIntoRequestId), eq(assistRequests.clientNonce, input.clientNonce)));
    const request = continuation && await getOwnedRequestSummary(device, principal, continuation.id);
    return request ? { status: 200, body: { request } } : null;
  }
  if (ticket.status === 'closed') {
    if (await lockRequestNonce(device, principal, input.clientNonce)) {
      return { status: 409, body: { code: 'nonce_conflict' } };
    }
    try {
      const request = await withDbTransaction(async () => {
        const continuation = await insertAssistRequest(device, principal, {
          entryPoint: 'form', text: input.body, blocking: row.blocking, wantsPerson: row.wantsPerson, clientNonce: input.clientNonce,
        }, ticket.id);
        await db.update(assistRequests).set({ foldedIntoRequestId: continuation.request.id }).where(owned(device, principal, id));
        return continuation.request;
      });
      return { status: 201, body: { request } };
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

/** A ticket merge moves a comment to the survivor and retains its original ticket id. */
async function replayMergedReply(device: RequestDevice, principal: RequestPrincipal, id: string, nonce: string) {
  const scope = ownedRequestConditions(device, principal);
  const visibleTickets = db.select({ id: assistRequests.ticketId }).from(assistRequests)
    .innerJoin(tickets, eq(tickets.id, assistRequests.ticketId))
    .where(and(scope, isNull(tickets.deletedAt)));
  const [comment] = await db.select({ id: ticketComments.id }).from(assistRequests)
    .innerJoin(ticketComments, eq(ticketComments.mergedFromTicketId, assistRequests.ticketId))
    .where(and(scope, eq(assistRequests.id, id), eq(ticketComments.clientNonce, nonce),
      eq(ticketComments.authorType, 'assist'), inArray(ticketComments.ticketId, visibleTickets))).limit(1);
  return comment ? { status: 200 as const, body: { comment } } : null;
}

export async function replyToAssistRequest(device: RequestDevice, principal: RequestPrincipal, id: string, input: AssistReply,
  inHelper: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()) {
  const ticketId = await inHelper(() => lookupTicket(device, principal, id));
  if (!ticketId) return null;
  const result = await runOutsideDbContext(() => withSystemDbAccessContext(() => writeReply(device, principal, id, ticketId, input)));
  if (!result) return inHelper(() => replayMergedReply(device, principal, id, input.clientNonce));
  if (result.event) await emitTicketEvent(result.event);
  return { status: result.status, body: result.body };
}
