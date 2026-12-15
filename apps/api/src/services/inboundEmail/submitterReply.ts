import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { contacts, customerEmailDomains, organizations, portalUsers } from '../../db/schema';
import { portalLoginEmailEquals } from '../portalLoginEmail';
import { normalizeRequesterEmail } from '../ticketRequesterEmail';
import { addressDomain } from './authenticationResults';
import type { MatchedTicket } from './threadMatcher';

/**
 * Whether an emailed reply comes from the person who opened a ticket that names
 * neither a login nor a contact (#14084). Such a ticket still records who asked,
 * in `submitter_email`: its domain does not onboard contacts, several contacts
 * share the address, the sender was unknown, or staff converted the message from
 * the review queue.
 *
 * The result is an author LABEL. It binds no contact, opens no portal access and
 * verifies no requester, which is why converting a message does not bind one:
 * the review queue holds messages whose sender nobody has vouched for.
 *
 * PRECONDITION: `from` is an address the reply's sender verdict names
 * (`verdictNamesSender`). The caller checks it; never pass an address taken
 * from a display name, a request body or an unverified message. It also runs in
 * the inbound worker's system DB context: a narrower scope would hide the other
 * organizations that must be able to say no.
 *
 * The addresses must be equal after trimming and lower-casing. Aliases and plus
 * tags are different addresses.
 *
 * Organization scope: the address survives a move to another organization, the
 * identity behind it does not move. So an address that this partner knows only
 * in ANOTHER organization (login, contact or mapped domain, a paused mapping
 * included) is not this ticket's requester. One known nowhere is contradicted by nothing, and the
 * ticket's own record of who asked stands.
 */
export async function isSubmitterReply(
  from: string,
  ticket: Pick<MatchedTicket, 'orgId' | 'submittedBy' | 'requesterContactId' | 'submitterEmail'>,
  partnerId: string,
): Promise<boolean> {
  // A ticket that names someone is decided by that identity alone.
  if (ticket.submittedBy !== null || ticket.requesterContactId !== null) return false;
  const address = normalizeRequesterEmail(from);
  if (address === null || address !== normalizeRequesterEmail(ticket.submitterEmail)) return false;

  // Which organizations know the address, never who: a shared mailbox or two
  // logins still count, where the pipeline's own lookups read them as no one.
  const logins = await db.selectDistinct({ orgId: portalUsers.orgId })
    .from(portalUsers)
    .innerJoin(organizations, eq(portalUsers.orgId, organizations.id))
    .where(and(eq(organizations.partnerId, partnerId), portalLoginEmailEquals(address)));
  const people = await db.selectDistinct({ orgId: contacts.orgId })
    .from(contacts)
    .innerJoin(organizations, eq(contacts.orgId, organizations.id))
    .where(and(eq(organizations.partnerId, partnerId), sql`lower(${contacts.email}) = ${address}`));
  const domains = await db.select({ orgId: customerEmailDomains.orgId })
    .from(customerEmailDomains)
    .where(and(eq(customerEmailDomains.partnerId, partnerId), eq(customerEmailDomains.domain, addressDomain(address) ?? '')));
  const known = [...logins, ...people, ...domains].map((row) => row.orgId);
  return known.length === 0 || known.includes(ticket.orgId);
}
