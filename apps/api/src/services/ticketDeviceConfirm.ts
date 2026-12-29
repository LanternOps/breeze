/**
 * A technician confirms the device linked to a ticket (AI-run helpdesk loop
 * W03, W00 C5).
 *
 * This is the ONE function that confirms an already-linked device. W04's
 * Diagnose route and W05's "Try again" call it; no later wave writes
 * `device_link_confirmed_by/at` another way. The only other stamp is a staff
 * route's own `deviceLinkStampFor('technician', …)` in the same statement that
 * sets the device. `ticketLinkTrustWriters.contract.test.ts` pins both.
 *
 * It emits no ticket event and writes no outbox row, so a confirm wakes no
 * triage. There is no AI tool action for it: a person vouches for the device.
 *
 * Imports ticketService.ts one way, as ticketMerge/execute.ts does.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { devices, ticketComments, tickets } from '../db/schema';
import { createAuditLogAsync } from './auditService';
import { assertTicketNotMerged } from './ticketMerge/errors';
import { lockTicketForWrite } from './ticketRowLock';
import {
  TicketServiceError,
  actorAuditDetails,
  actorAuditIdentity,
  actorAuthorFields,
  humanUserId,
  type TicketActor,
} from './ticketService';

export async function confirmTicketDevice(
  ticketId: string,
  input: { deviceId: string },
  actor: TicketActor,
): Promise<{ id: string; deviceId: string; deviceLinkConfirmedBy: string; deviceLinkConfirmedAt: Date }> {
  const userId = humanUserId(actor, 'Confirming a ticket device');

  const locked = await lockTicketForWrite(db, ticketId);
  if (!locked || locked.deletedAt) throw new TicketServiceError('Ticket not found', 404);
  assertTicketNotMerged(locked);

  const now = new Date();
  // Compare-and-set on the device the technician saw: a device changed since
  // (or a ticket with no device) confirms nothing.
  const [updated] = await db
    .update(tickets)
    .set({ deviceLinkConfirmedBy: userId, deviceLinkConfirmedAt: now })
    .where(and(eq(tickets.id, ticketId), eq(tickets.deviceId, input.deviceId)))
    .returning({ id: tickets.id, orgId: tickets.orgId, deviceLinkSource: tickets.deviceLinkSource });
  if (!updated) {
    throw new TicketServiceError('The ticket device changed', 409, 'TICKET_DEVICE_CHANGED');
  }

  // Named on the feed the way updateTicketFields names a device. Read after
  // the ticket row (and so its org) is locked; pinned to the ticket's org.
  const [device] = await db
    .select({ hostname: devices.hostname, displayName: devices.displayName })
    .from(devices)
    .where(and(eq(devices.id, input.deviceId), eq(devices.orgId, updated.orgId)))
    .limit(1);
  const name = device ? (device.displayName ?? device.hostname ?? 'unknown device') : 'unknown device';

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'system',
    content: `Confirmed device ${name}`,
    isPublic: false,
    newValue: input.deviceId,
  });

  await createAuditLogAsync({
    orgId: updated.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.device_confirm',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { deviceId: input.deviceId, deviceLinkSource: updated.deviceLinkSource, ...actorAuditDetails(actor) },
    result: 'success',
  });

  return { id: updated.id, deviceId: input.deviceId, deviceLinkConfirmedBy: userId, deviceLinkConfirmedAt: now };
}
