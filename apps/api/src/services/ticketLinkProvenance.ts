/**
 * Stamp helpers for a ticket's device-link and requester provenance (AI-run
 * helpdesk loop W03, W00 C5).
 *
 * Every writer that sets `tickets.device_id` passes its source explicitly; the
 * source is never derived from `actor.kind` (an attended Wisp chat runs as a
 * `user` actor but chose the device as the AI). The database trigger
 * `breeze_tickets_link_provenance` is the backstop for a writer that forgets.
 *
 * This file imports only types (from ticketService.ts, which imports it, and
 * from the auth middleware), so there is no runtime cycle.
 */
import type { DeviceLinkSource } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import type { TicketActor } from './ticketService';

export type DeviceLinkStamp = {
  deviceLinkSource: DeviceLinkSource;
  deviceLinkConfirmedBy: string | null;
  deviceLinkConfirmedAt: Date | null;
};

/**
 * The column values a writer stamps beside a non-null `device_id`. A
 * technician's link carries their confirmation in the same statement, which is
 * how the trigger tells a re-attestation from a write that forgot to restamp.
 */
export function deviceLinkStampFor(source: DeviceLinkSource, confirmingUserId: string | null, now: Date): DeviceLinkStamp {
  if (source === 'technician') {
    if (!confirmingUserId) throw new Error('A technician device link needs the confirming user');
    return { deviceLinkSource: 'technician', deviceLinkConfirmedBy: confirmingUserId, deviceLinkConfirmedAt: now };
  }
  return { deviceLinkSource: source, deviceLinkConfirmedBy: null, deviceLinkConfirmedAt: null };
}

/**
 * The source a staff ticket route stamps: `technician` for an interactive
 * session, `api` for an API key or MCP token on the same route.
 */
export function staffRouteDeviceLinkSource(auth: Pick<AuthContext, 'principal'>): 'technician' | 'api' {
  // The same test as isInteractiveUserSession (middleware/auth.ts), read here
  // without a runtime import of the middleware so this file stays a leaf. A
  // context without a principal is not a session: fail closed to 'api'.
  return auth.principal?.kind === 'user_session' ? 'technician' : 'api';
}

/**
 * Requester verification for a create that carries no explicit value: a staff
 * user who names a login or a contact picked that person (`staff_selected`);
 * every other create is `none`. Never a verified value: those are passed
 * explicitly by the portal route and inbound email only.
 */
export function derivedRequesterVerification(
  actorKind: TicketActor['kind'],
  named: { submittedBy: string | null; requesterContactId: string | null },
): 'staff_selected' | 'none' {
  return actorKind === 'user' && (named.submittedBy !== null || named.requesterContactId !== null) ? 'staff_selected' : 'none';
}
