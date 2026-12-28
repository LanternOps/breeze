/**
 * Staff confirm a contact as a ticket requester, once (AI-run helpdesk loop
 * W03, W00 C5, decided by Todd 2026-11-24 (b)).
 *
 * An email-, AI- or unknown-origin contact is not a verified requester until a
 * staff member vouches for it. This is the ONE writer of
 * `contacts.requester_confirmed_by/at` (pinned by
 * ticketLinkTrustWriters.contract.test.ts).
 *
 * No retroactive change: confirming never touches `tickets`. Verified requester
 * values are INSERT-only, so the contact's NEXT new ticket is matched_contact
 * and the existing ones keep what they were filed with.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { ContactCreatedVia } from '@breeze/shared';
import { contacts } from '../../db/schema';
import type { ContactExecutor } from './compat';

export interface RequesterConfirmResult {
  confirmed: string[];
  alreadyConfirmed: string[];
  notFound: string[];
  /** The rows this call confirmed, for the caller's per-contact audit. */
  confirmedContacts: Array<{ id: string; name: string | null; createdVia: ContactCreatedVia }>;
}

export async function confirmContactsAsRequester(
  exec: ContactExecutor,
  input: { orgId: string; contactIds: string[] },
  actor: { userId: string },
): Promise<RequesterConfirmResult> {
  const ids = [...new Set(input.contactIds)];
  if (ids.length === 0) return { confirmed: [], alreadyConfirmed: [], notFound: [], confirmedContacts: [] };

  // One compare-and-set: a contact already confirmed keeps its first stamp.
  const confirmedContacts = await exec
    .update(contacts)
    .set({ requesterConfirmedBy: actor.userId, requesterConfirmedAt: new Date() })
    .where(and(eq(contacts.orgId, input.orgId), inArray(contacts.id, ids), isNull(contacts.requesterConfirmedBy)))
    .returning({ id: contacts.id, name: contacts.name, createdVia: contacts.createdVia });

  const confirmed = new Set(confirmedContacts.map((c) => c.id));
  const rest = ids.filter((id) => !confirmed.has(id));
  const existing = rest.length > 0
    ? await exec
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.orgId, input.orgId), inArray(contacts.id, rest)))
    : [];
  const alreadyConfirmed = new Set(existing.map((c) => c.id));

  return {
    confirmed: ids.filter((id) => confirmed.has(id)),
    alreadyConfirmed: rest.filter((id) => alreadyConfirmed.has(id)),
    notFound: rest.filter((id) => !alreadyConfirmed.has(id)),
    confirmedContacts,
  };
}

/** The site pin of each named contact in this org, for the caller's site-reach check. */
export async function loadContactSites(
  exec: ContactExecutor,
  orgId: string,
  contactIds: string[],
): Promise<Array<{ id: string; siteId: string | null }>> {
  if (contactIds.length === 0) return [];
  return exec
    .select({ id: contacts.id, siteId: contacts.siteId })
    .from(contacts)
    .where(and(eq(contacts.orgId, orgId), inArray(contacts.id, contactIds)));
}
