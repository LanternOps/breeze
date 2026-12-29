/**
 * How a contact was created, and whether staff have confirmed it as a ticket
 * requester (AI-run helpdesk loop W00 C5, decided 2026-11-24 (b)).
 *
 * Stored in `contacts.created_via`, `contacts.requester_confirmed_by` and
 * `contacts.requester_confirmed_at`.
 */

export const CONTACT_CREATED_VIA = ['staff', 'import', 'portal', 'email', 'ai', 'unknown'] as const;
export type ContactCreatedVia = (typeof CONTACT_CREATED_VIA)[number];

/** Origins trusted as a requester without a staff confirmation. */
export const REQUESTER_TRUSTED_ORIGINS: readonly ContactCreatedVia[] = ['staff', 'import', 'portal'];

/**
 * W00 C5: a contact is requester-trusted when it came from a trusted origin, or
 * a staff member has confirmed it once. An email-, AI- or unknown-origin
 * contact is unverified until confirmed.
 */
export function isRequesterTrustedContact(c: { createdVia: string | null; requesterConfirmedBy: string | null }): boolean {
  if (c.requesterConfirmedBy) return true;
  return c.createdVia !== null && (REQUESTER_TRUSTED_ORIGINS as readonly string[]).includes(c.createdVia);
}
