/**
 * Which person an email's address stands for. The server lists logins and
 * contact records side by side, so one person with both comes twice.
 */
import type { ContactCandidate } from './api';

const normal = (value: string | null): string => (value ?? '').trim().toLowerCase();

/**
 * The people of one organization. A contact record is left out when a login
 * with the same address AND the same name stands for it: the ticket service
 * finds the login's own contact. A different name stays, because two people
 * can share an address and nobody here may guess which one it is.
 */
export function peopleOf(contacts: ContactCandidate[], orgId: string | null): ContactCandidate[] {
  if (!orgId) return [];
  const own = contacts.filter((c) => c.orgId === orgId);
  const logins = own.filter((c) => c.kind === 'portal_user');
  return own.filter(
    (c) =>
      c.kind === 'portal_user' ||
      !logins.some((l) => normal(l.email) === normal(c.email) && normal(l.name) === normal(c.name)),
  );
}

export function samePerson(a: ContactCandidate | null, b: ContactCandidate | null): boolean {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

/** The technician's choice while it still fits, else the only person there is. */
export function contactInEffect(
  people: ContactCandidate[],
  chosen: ContactCandidate | null,
): ContactCandidate | null {
  return people.find((p) => samePerson(p, chosen)) ?? (people.length === 1 ? people[0]! : null);
}
