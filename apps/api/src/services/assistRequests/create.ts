import { subjectFromText, type AssistRequestCreate } from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { aiSessions, assistRequests, devices, organizations } from '../../db/schema';
import { assertTicketNotMerged } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { assertTicketCreationAllowed } from '../serviceManagement';
import { createTicket } from '../ticketService';
import { helperOwnedSessionConditions, ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';
import { assistDisplayName, assistTicketActor } from './displayName';
import { getOwnedRequestSummary } from './list';

/** The caller holds the writing transaction, including the old ticket/request locks for a continuation. */
export async function insertAssistRequest(
  device: RequestDevice, principal: RequestPrincipal, input: AssistRequestCreate, continuationOfTicketId?: string,
) {
  const actor = assistTicketActor(principal.displayUsername);
  const ticket = await createTicket({
    orgId: device.orgId, deviceId: device.id, source: 'assist', deviceLinkSource: 'assist',
    subject: input.subject ?? subjectFromText(input.text), description: input.text,
    priority: input.blocking ? 'high' : 'normal', submitterName: assistDisplayName(principal.displayUsername) ?? undefined, continuationOfTicketId,
  }, actor);
  const locked = await lockTicketForWrite(db, ticket.id);
  assertTicketNotMerged(locked);
  const [row] = await db.insert(assistRequests).values({
    ticketId: ticket.id, orgId: device.orgId, originDeviceId: device.id, originAgentId: device.agentId,
    originOwnershipEpoch: device.ownershipEpoch, ownerKey: principal.principalKey, ownerKind: principal.principalKind,
    ownerDisplayName: principal.displayUsername, entryPoint: input.entryPoint, aiSessionId: input.sessionId,
    blocking: input.blocking, wantsPerson: input.wantsPerson, contactHint: input.contactHint, clientNonce: input.clientNonce,
  }).returning({ id: assistRequests.id });
  const request = row && await getOwnedRequestSummary(device, principal, row.id);
  if (!request) throw new Error('Created Assist request is missing');
  return { request, ticketId: ticket.id };
}

async function replay(device: RequestDevice, principal: RequestPrincipal, clientNonce: string) {
  const [row] = await db.select({ id: assistRequests.id }).from(assistRequests)
    .where(and(ownedRequestConditions(device, principal), eq(assistRequests.clientNonce, clientNonce))).limit(1);
  const request = row && await getOwnedRequestSummary(device, principal, row.id);
  return request ? { request, created: false } : null;
}

/** Serialize the independent ticket number and audit effects before allocating either one. */
export async function lockRequestNonce(device: RequestDevice, principal: RequestPrincipal, nonce: string) {
  const key = JSON.stringify(['assist-request-create', device.agentId, device.ownershipEpoch,
    principal.principalKey, nonce.toLowerCase()]);
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  return replay(device, principal, nonce);
}

async function readCreateBinding(device: RequestDevice, principal: RequestPrincipal, input: AssistRequestCreate, lock: boolean) {
  const binding = db.select({ partnerId: organizations.partnerId }).from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(and(eq(devices.id, device.id), eq(devices.agentId, device.agentId),
      eq(devices.ownershipEpoch, device.ownershipEpoch), eq(devices.orgId, device.orgId)));
  const [live] = await (lock ? binding.for('share', { of: devices }) : binding);
  if (!live) return null;
  if (input.entryPoint === 'chat') {
    if (!input.sessionId) return null;
    const sessionQuery = db.select({ id: aiSessions.id }).from(aiSessions)
      .where(and(eq(aiSessions.id, input.sessionId), eq(aiSessions.deviceId, device.id), eq(aiSessions.orgId, device.orgId),
        ...helperOwnedSessionConditions(principal.principalKey)));
    const [session] = await (lock ? sessionQuery.for('share') : sessionQuery);
    if (!session) return null;
  }
  return live;
}

export async function createAssistRequest(
  device: RequestDevice, principal: RequestPrincipal, input: AssistRequestCreate,
  inHelper: <T>(read: () => Promise<T>) => Promise<T> = read => read(),
) {
  if (!await inHelper(() => readCreateBinding(device, principal, input, false))) return null;

  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Bind the write to the install and chat owner the helper context authorized.
    const live = await readCreateBinding(device, principal, input, true);
    if (!live) return null;
    const alreadyCreated = await lockRequestNonce(device, principal, input.clientNonce);
    if (alreadyCreated) {
      // createTicket checks this on first delivery; replay has the same availability contract.
      await assertTicketCreationAllowed(live.partnerId);
      return alreadyCreated;
    }
    try {
      const { request } = await withDbTransaction(() => insertAssistRequest(device, principal, input));
      return { request, created: true };
    } catch (error) {
      if (!isPgUniqueViolation(error, 'assist_requests_nonce_uq')) throw error;
      return replay(device, principal, input.clientNonce);
    }
  }));
}
