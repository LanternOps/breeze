import { subjectFromText, type assistRequestStartSchema, type AssistRequestStartResult } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db, runAfterDbContextCommit, withDbTransaction } from '../../db';
import { assistRequests, ticketComments, tickets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { emitTicketEvent, type TicketEventInput } from '../ticketEvents';
import { assertTicketNotMerged } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { actorAuthorFields, createTicket, type PendingTicketCreateAudit, writeTicketCommentedOutbox } from '../ticketService';
import { readAssistDeviceBinding, type RequestDevice } from './access';
import { noteAssistStaffActivity } from './activity';
import { assistDeviceUnreachable } from './availability';
import { assistRecipientRefMatches, resolveAssistRecipient } from './recipients';

type StartInput = z.infer<typeof assistRequestStartSchema>;
type StartResult = AssistRequestStartResult | { code: 'recipient_changed' | 'nonce_conflict' | 'device_unreachable' };

async function replay(device: RequestDevice, input: StartInput, userId: string): Promise<StartResult | null> {
  const [row] = await db.select({
    ticketId: assistRequests.ticketId, requestId: assistRequests.id,
    ticketNumber: sql<string>`coalesce(${tickets.internalNumber}, ${tickets.ticketNumber})`,
    commentId: ticketComments.id, userId: ticketComments.userId, content: ticketComments.content,
    originAgentId: assistRequests.originAgentId, originOwnershipEpoch: assistRequests.originOwnershipEpoch,
    ownerKey: assistRequests.ownerKey,
  }).from(assistRequests)
    .innerJoin(tickets, eq(tickets.id, assistRequests.ticketId))
    .leftJoin(ticketComments, and(eq(ticketComments.ticketId, assistRequests.ticketId),
      eq(ticketComments.clientNonce, assistRequests.clientNonce)))
    .where(and(eq(assistRequests.originDeviceId, device.id), eq(assistRequests.entryPoint, 'technician'),
      eq(assistRequests.clientNonce, input.clientNonce))).limit(1);
  if (!row) return null;
  if (!row.commentId) throw new Error('Technician-started request has no opening comment');
  const origin = { id: device.id, agentId: row.originAgentId, ownershipEpoch: row.originOwnershipEpoch };
  if (row.userId !== userId || row.content !== input.message
    || !assistRecipientRefMatches(origin, row.ownerKey, input.recipientRef)) return { code: 'nonce_conflict' };
  return { ticketId: row.ticketId, ticketNumber: row.ticketNumber, requestId: row.requestId,
    commentId: row.commentId, created: false };
}

async function insertStart(
  caller: AuthContext, device: RequestDevice, input: StartInput,
): Promise<StartResult | { result: AssistRequestStartResult; audit: PendingTicketCreateAudit; event: TicketEventInput }> {
  const key = JSON.stringify(['assist-request-start', device.id, input.clientNonce.toLowerCase()]);
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const existing = await replay(device, input, caller.user.id);
  if (existing) return existing;

  // Keep the install stable through commit, but allow retries after an account change.
  const binding = await readAssistDeviceBinding(device, true);
  if (!binding) return { code: 'recipient_changed' };
  // Read under the lock: a device quarantined since the route checked gets no ticket.
  if (assistDeviceUnreachable(binding)) return { code: 'device_unreachable' };
  const recipient = await resolveAssistRecipient(device, input.recipientRef);
  if (!recipient) return { code: 'recipient_changed' };

  const actor = { kind: 'user' as const, userId: caller.user.id, name: caller.user.name, email: caller.user.email };
  const audit: PendingTicketCreateAudit = {};
  const ticket = await createTicket({
    orgId: device.orgId, deviceId: device.id, source: 'assist', deviceLinkSource: 'assist',
    assigneeId: actor.userId, subject: input.subject.trim() || subjectFromText(input.message),
    description: input.message, responseTarget: 'none', submitterName: recipient.displayName,
  }, actor, undefined, audit);
  const locked = await lockTicketForWrite(db, ticket.id);
  assertTicketNotMerged(locked);
  if (!locked) throw new Error('Created Assist ticket is missing');
  const [request] = await db.insert(assistRequests).values({
    ticketId: ticket.id, orgId: device.orgId, originDeviceId: device.id, originAgentId: device.agentId,
    originOwnershipEpoch: device.ownershipEpoch, ownerKey: recipient.principalKey, ownerKind: recipient.ownerKind,
    ownerDisplayName: recipient.displayName, entryPoint: 'technician', wantsPerson: false, blocking: false,
    clientNonce: input.clientNonce,
  }).returning({ id: assistRequests.id });
  if (!request) throw new Error('Created Assist request is missing');

  const author = actorAuthorFields(actor);
  const [comment] = await db.insert(ticketComments).values({
    ...author, ticketId: ticket.id, content: input.message, clientNonce: input.clientNonce,
    channel: 'console', authorRole: 'technician', commentType: 'comment', isPublic: true,
  }).returning({ id: ticketComments.id });
  if (!comment) throw new Error('Created Assist comment is missing');
  await writeTicketCommentedOutbox({
    orgId: device.orgId, ticketId: ticket.id, commentId: comment.id, isPublic: true,
    originPrincipalKind: author.originPrincipalKind, originPrincipalId: author.originPrincipalId,
  });
  await noteAssistStaffActivity(db, ticket.id);
  const event: TicketEventInput = {
    type: 'ticket.commented', ticketId: ticket.id, orgId: device.orgId, partnerId: ticket.partnerId,
    actorUserId: actor.userId, payload: { commentId: comment.id, isPublic: true },
  };
  return { audit, event, result: { ticketId: ticket.id, ticketNumber: ticket.internalNumber ?? ticket.ticketNumber,
    requestId: request.id, commentId: comment.id, created: true } };
}

export async function startTechnicianAssistRequest(
  caller: AuthContext, device: RequestDevice, input: StartInput,
): Promise<StartResult> {
  try {
    const outcome = await withDbTransaction(() => insertStart(caller, device, input));
    if (!('result' in outcome)) return outcome;
    // A savepoint release is not the request commit. Register only after it succeeds.
    if (outcome.audit.publish) runAfterDbContextCommit('assist-start-audit', outcome.audit.publish);
    runAfterDbContextCommit('assist-start-comment', () => emitTicketEvent(outcome.event));
    return outcome.result;
  } catch (error) {
    if (!isPgUniqueViolation(error, 'assist_requests_nonce_uq')
      && !isPgUniqueViolation(error, 'ticket_comments_client_nonce_uq')) throw error;
    return await replay(device, input, caller.user.id) ?? { code: 'nonce_conflict' };
  }
}
