import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { assistRequests } from '../../db/schema';
import { lockTicketForWrite } from '../ticketRowLock';
import { ownedRequestConditions, resolveOwnedRequestHead, type RequestDevice, type RequestPrincipal } from './access';
import { getOwnedRequestSummary } from './list';

export function owned(device: RequestDevice, principal: RequestPrincipal, id: string) {
  return and(ownedRequestConditions(device, principal), eq(assistRequests.id, id));
}

export async function lookupTicket(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const [row] = await db.select({ ticketId: assistRequests.ticketId }).from(assistRequests)
    .where(owned(device, principal, id)).limit(1);
  return row?.ticketId;
}

export async function lockOwnedRequest(device: RequestDevice, principal: RequestPrincipal, id: string, ticketId: string) {
  const ticket = await lockTicketForWrite(db, ticketId);
  if (!ticket || ticket.deletedAt || ticket.orgId !== device.orgId) return null;
  const [row] = await db.select().from(assistRequests)
    .where(and(owned(device, principal, id), eq(assistRequests.ticketId, ticketId))).for('update');
  return row && { ticket, row };
}

export async function movedRequest(device: RequestDevice, principal: RequestPrincipal, id: string) {
  const head = await resolveOwnedRequestHead(device, principal, id);
  if (!head || head === id) return null;
  const request = await getOwnedRequestSummary(device, principal, head);
  return request && { code: 'request_moved' as const, request };
}
