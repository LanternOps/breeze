import { useCallback, useEffect, useRef, useState } from 'react';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '@/components/shared/states/loadError';
import { fetchWithAuth } from '../stores/auth';
import { contactsPage } from './api/callerVerification';

export interface TicketRequesterOption {
  id: string;
  name: string | null;
  email: string | null;
  phone?: string | null;
  contactId?: string;
}

export const contactRequesterValue = (id: string) => `contact:${id}`;

export function requesterLabel(requester: TicketRequesterOption): string {
  if (requester.name && requester.email) return `${requester.name} (${requester.email})`;
  return requester.name || requester.email || requester.phone || requester.id;
}

/** The two lists a requester is chosen from. Each is read, refused and retried on its own. */
export const REQUESTER_SOURCES = ['portalUsers', 'contacts'] as const;
export type RequesterSource = (typeof REQUESTER_SOURCES)[number];

export interface RequesterRead {
  /** Null when the list could not be read. */
  options: TicketRequesterOption[] | null;
  error: LoadError | null;
}

async function portalUsers(orgId: string): Promise<TicketRequesterOption[]> {
  const response = await fetchWithAuth(`/tickets/requesters?orgId=${encodeURIComponent(orgId)}`);
  if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
  const body = await response.json() as { data: TicketRequesterOption[] };
  if (!Array.isArray(body.data)) throw new Error('Requester response is missing its data list');
  return body.data;
}

async function contacts(orgId: string): Promise<TicketRequesterOption[]> {
  const result = await contactsPage(orgId, 1);
  return result.data.slice(0, 100).map((contact) => ({ ...contact, id: contactRequesterValue(contact.id), contactId: contact.id }));
}

const READERS: Record<RequesterSource, (orgId: string) => Promise<TicketRequesterOption[]>> = { portalUsers, contacts };

/** Never throws: the other list and manual entry stay usable when one list fails. */
export async function loadRequesterSource(source: RequesterSource, orgId: string): Promise<RequesterRead> {
  try {
    return { options: await READERS[source](orgId), error: null };
  } catch (err) {
    console.warn(`[ticket-requesters] ${source} unavailable`, err);
    return { options: null, error: loadErrorFromThrown(err) };
  }
}

type Reads = Record<RequesterSource, RequesterRead>;
const NOTHING_READ: Reads = { portalUsers: { options: null, error: null }, contacts: { options: null, error: null } };

export interface TicketRequesters {
  options: TicketRequesterOption[];
  /** The lists that are missing from `options`, and why. */
  failures: Array<{ source: RequesterSource; error: LoadError }>;
  /** Reads one list again; its failure stays until the answer. */
  retry(source: RequesterSource): Promise<void>;
}

/** The requesters an organization's ticket can name. Null reads nothing. */
export function useTicketRequesters(orgId: string | null): TicketRequesters {
  const [state, setState] = useState<{ orgId: string | null; reads: Reads }>({ orgId: null, reads: NOTHING_READ });
  // Changes with the organization, so that an answer for an earlier one is dropped.
  const generation = useRef(0);

  const read = useCallback(async (source: RequesterSource) => {
    if (!orgId) return;
    const mine = generation.current;
    const result = await loadRequesterSource(source, orgId);
    if (mine !== generation.current) return;
    setState((prev) => ({ orgId, reads: { ...(prev.orgId === orgId ? prev.reads : NOTHING_READ), [source]: result } }));
  }, [orgId]);

  useEffect(() => {
    generation.current += 1;
    setState({ orgId, reads: NOTHING_READ });
    for (const source of REQUESTER_SOURCES) void read(source);
    return () => { generation.current += 1; };
  }, [orgId, read]);

  const reads = state.orgId === orgId ? state.reads : NOTHING_READ;
  return {
    options: REQUESTER_SOURCES.flatMap((source) => reads[source].options ?? []),
    failures: REQUESTER_SOURCES.flatMap((source) => {
      const { error } = reads[source];
      return error ? [{ source, error }] : [];
    }),
    retry: read,
  };
}
