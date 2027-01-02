import { renderFormResponses, type TicketFormField } from '@breeze/shared';
import { holds } from '../../lib/findMade';
import { readForCheck, type ServerRead } from '../../lib/outcomeCheck';

/** The requester as it is sent: a contact, a login, or a name and an address. Empty: the server takes the person who sends it. */
export interface SentRequester { requesterContactId?: string; submittedBy?: string; submitterName?: string; submitterEmail?: string }

export interface SentTicket {
  orgId: string;
  /** As the server keeps it. Empty: the server made it from the form. */
  subject: string;
  description: string;
  form?: { name: string; fields: TicketFormField[]; responses: Record<string, unknown> };
  deviceId?: string;
  requester: SentRequester;
  /** Who sends it. Undefined: not known here. */
  ownName?: string | null;
  pressedAt: number;
}

export interface ListedTicket { id: string; internalNumber: string | null; subject: string; orgId: string; source?: string; createdAt: string }

/** `made`: the ticket that was sent. `maybe`: it can be, and only the person knows. */
export type TicketMatch = { made?: ListedTicket; maybe?: ListedTicket };

/** The words alone: no markup, no spaces. Both sides go through it, so nothing that looks like a tag is lost on one of them. */
const words = (text: string) => (new DOMParser().parseFromString(text, 'text/html').body.textContent ?? '').replace(/\s+/g, '');

function fits(sent: SentTicket, stored: string | null | undefined): 'made' | 'maybe' | null {
  const has = (stored ?? '').trim();
  const typed = sent.description.trim();
  if (!sent.form) {
    if (!typed || !has) return typed === has ? 'made' : null;
    return words(typed) !== '' ? (words(typed) === words(has) ? 'made' : null) : typed === has ? 'made' : null;
  }
  // The server puts the answers below the words. The form's own introduction, which this page does not know, can stand between them.
  const [start, end, all] = [words(typed), words(renderFormResponses(sent.form, sent.form.responses)), words(has)];
  if (all.length < start.length + end.length || !all.startsWith(start) || !all.endsWith(end)) return null;
  return all.length === start.length + end.length && sent.subject ? 'made' : 'maybe';
}

/** The stored ticket has the device and the requester that were sent. Not so, it can be the one of a colleague, or it was changed since. */
function hasSameDetails({ deviceId, requester, ownName }: SentTicket, stored: object): boolean {
  const { requesterContactId, submittedBy, submitterName, submitterEmail } = requester;
  const manual = submitterName !== undefined || submitterEmail !== undefined;
  return holds(stored, {
    deviceId: deviceId ?? null,
    submittedBy: submittedBy ?? null,
    ...(requesterContactId ? { requesterContactId }
      // The server adds the contact of a login by itself, and the contact that a typed person was saved as.
      : submittedBy ? {}
        : manual ? { submitterEmail: submitterEmail ?? null, ...(submitterName !== undefined ? { submitterName } : {}) }
          : { requesterContactId: null, submitterEmail: null, ...(ownName !== undefined ? { submitterName: ownName } : {}) }),
  });
}

/** What this tab has made already: none of them is the one whose answer was lost. */
const madeHere = new Set<string>();
export const noteMadeTicket = (id: string): void => { madeHere.add(id); };
export const forgetMadeTickets = (): void => madeHere.clear();

/** More tickets than this were not made in one organization since the press. */
const MAX_READS = 10;

/** Looks for a ticket whose answer was lost: first in the list, then in the tickets that can be it. */
export async function findSentTicket(sent: SentTicket): Promise<TicketMatch> {
  const list: ServerRead<ListedTicket[]> = await readForCheck(`/tickets?orgId=${encodeURIComponent(sent.orgId)}&sort=newest&limit=100`);
  const candidates = list.data.filter((row) => !madeHere.has(row.id) && row.orgId === sent.orgId && row.source === 'manual' && list.since(row.createdAt, sent.pressedAt)
    && (!sent.subject || row.subject.trim() === sent.subject)).slice(0, MAX_READS);
  let maybe: ListedTicket | undefined;
  for (const row of candidates) {
    const { data } = await readForCheck<{ description?: string | null }>(`/tickets/${row.id}`);
    const fit = fits(sent, data.description);
    if (fit === 'made' && hasSameDetails(sent, data)) return { made: row };
    if (fit) maybe ??= row;
  }
  return { maybe };
}
