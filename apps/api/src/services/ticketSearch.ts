import { and, ilike, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { ticketExternalRefs, tickets } from '../db/schema';
import { escapeLike } from '../utils/sql';

/** What the two ticket numbers are compared with: the term without ONE leading `#`. */
export function ticketNumberTerm(search: string): string {
  return search.trim().replace(/^#/, '').trim();
}

/**
 * True for a ticket whose WHOLE imported source number is `search`, looked up in
 * `visibleOrgIds` only (see {@link ticketSearchCondition}). Shared by the search
 * condition and the global search rank, so the two cannot disagree.
 */
export function ticketSourceNumberMatch(search: string, visibleOrgIds: readonly string[] | null): SQL {
  const refOrgs = visibleOrgIds === null
    ? undefined
    : visibleOrgIds.length > 0 ? inArray(ticketExternalRefs.orgId, [...visibleOrgIds]) : sql`false`;
  return sql`${tickets.id} IN (SELECT ${ticketExternalRefs.ticketId} FROM ${ticketExternalRefs} WHERE ${and(
    refOrgs,
    isNotNull(ticketExternalRefs.externalNumber),
    sql`lower(${ticketExternalRefs.externalNumber}) = lower(${search.trim()})`,
  )})`;
}

/**
 * The staff ticket search box (routes/tickets/tickets.ts): a substring of the
 * subject, the Breeze number (`internal_number`, T-2026-0001, which customers
 * also see since #12865) or the older 10-character `ticket_number` (#12678;
 * what customers saw before #12865, still quoted from old mail), or — #8313
 * (spec §5) — the WHOLE source number an import recorded on
 * `ticket_external_refs.external_number`
 * (Zammad's "#41023"), case-insensitively. The source number is matched
 * exactly, through the (org_id, lower(external_number)) index: a substring
 * match over every integration's refs would be unindexable. Breeze still
 * allocates its own number; the source number is never the ticket number.
 *
 * `visibleOrgIds` bounds the ref lookup to the caller's orgs (RLS bounds it
 * too); null for a system-scope caller, an empty list matches nothing.
 */
export function ticketSearchCondition(search: string, visibleOrgIds: readonly string[] | null): SQL {
  // Pasted padding is never meant: trim once for every field. A blank term
  // matches nothing (a bare `%%` would match every ticket).
  const whole = search.trim();
  if (!whole) return sql`false`;
  const term = `%${escapeLike(whole)}%`;
  // The portal shows the customer's number as `#T-2026-0003` (#12865), and older
  // tickets' mail and bookmarks as `#CODE`, so both number matches ignore ONE
  // leading `#` (and the space after it). The subject keeps it: a subject may
  // legitimately contain a `#`.
  const number = ticketNumberTerm(whole);
  const numberTerm = number ? `%${escapeLike(number)}%` : undefined;
  return or(
    ilike(tickets.subject, term),
    // A lone `#` keeps the literal internal-number match it always had.
    ilike(tickets.internalNumber, numberTerm ?? term),
    numberTerm ? ilike(tickets.ticketNumber, numberTerm) : undefined,
    ticketSourceNumberMatch(whole, visibleOrgIds),
  )!;
}
