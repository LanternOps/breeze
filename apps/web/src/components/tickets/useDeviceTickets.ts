// The tickets of one device, newest first: as many as are asked for, from as many pages as that takes.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RecordFetch } from '@/hooks/useRecordOrg';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { STATUS_ORDER } from './ticketFilterQuery';
import type { TicketStatus, TicketSummary } from './ticketConfig';

/** The most rows GET /tickets gives at a time. */
const LIST_PAGE = 100;
/** How often the pages are read, at most, until they add up. */
const MAX_READS = 3;

export const STATUS_GROUPS = { 'group-open': 'open', 'group-closed': 'closed' } as const;

/** What the address may name: one status, or one of the two groups; anything else is every status. */
export function deviceTicketStatus(value: string): string {
  return Object.hasOwn(STATUS_GROUPS, value) || (STATUS_ORDER as readonly string[]).includes(value) ? value : '';
}

/** Whether a list with this filter holds a ticket of this status. */
function holdsStatus(filter: string, status: TicketStatus): boolean {
  if (filter === 'group-open') return status !== 'resolved' && status !== 'closed';
  if (filter === 'group-closed') return status === 'resolved' || status === 'closed';
  return filter === '' || filter === status;
}

interface Answer {
  /** Whose rows these are: the request without its page. */
  query: string;
  /** The status it asks for. */
  status: string;
  /** How many were asked for. */
  size: number;
  rows: TicketSummary[];
  total: number;
  incomplete: boolean;
}

export interface DeviceTickets {
  /** Null until the tickets of this filter were read. */
  tickets: TicketSummary[] | null;
  /** Tickets that match, on every page. */
  total: number;
  /** "Show more" is being read; the rows stay. */
  growing: boolean;
  /** With `tickets`: only the rest of them is missing, or, when `stale`, they are not fresh. */
  error: LoadError | undefined;
  stale: boolean;
  /** The tickets kept changing while they were read: one may be missing. */
  incomplete: boolean;
  reload(): void;
  /** Writes an accepted change into the rows on screen; null, or a status that the filter does not hold, takes the ticket off the list. */
  patch(id: string, change: Partial<TicketSummary> | null): void;
}

export function useDeviceTickets(send: RecordFetch, { deviceId, status, search, size }: { deviceId: string; status: string; search: string; size: number }): DeviceTickets {
  const params = new URLSearchParams({ deviceId, sort: 'newest' });
  if (Object.hasOwn(STATUS_GROUPS, status)) params.set('statusGroup', STATUS_GROUPS[status as keyof typeof STATUS_GROUPS]);
  else if (status) params.set('status', status);
  if (search) params.set('search', search);
  const query = params.toString();

  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failure, setFailure] = useState<{ query: string; size: number; error: LoadError | undefined; stale: boolean } | null>(null);
  const latest = useRef(answer);
  latest.current = answer;
  // Only the newest read may draw: one that left before another filter or an
  // action on a row would bring the old rows back.
  const newestRead = useRef(0);

  const running = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const read = ++newestRead.current;
    running.current?.abort();
    const { signal } = (running.current = new AbortController());
    const limit = Math.min(size, LIST_PAGE);
    let found = new Map<string, TicketSummary>();
    let total = 0;
    setFailure(null);
    try {
      // Pages go by number: a ticket deleted between two of them moves the next one
      // onto the page that was read already. Then the pages do not add up.
      let whole = false;
      for (let turn = 0; turn < MAX_READS && !whole; turn++) {
        const rows = new Map<string, TicketSummary>();
        let moved = false;
        for (let page = 1; page === 1 || (rows.size < size && (page - 1) * limit < total); page++) {
          const res = await send(`/tickets?${query}&limit=${limit}&page=${page}`, { signal });
          const body = (await res.json().catch(() => null)) as { data?: TicketSummary[]; pagination?: { total?: number } } | null;
          if (read !== newestRead.current) return;
          if (!res.ok) throw loadErrorFromStatus(res.status, body);
          if (!Array.isArray(body?.data)) throw new Error('GET /tickets answered without a list');
          for (const row of body.data) rows.set(row.id, row);
          // What an earlier turn found stays until this one has as much, in case it fails.
          if (rows.size >= found.size) found = rows;
          const count = body.pagination?.total ?? rows.size;
          moved ||= page > 1 && count !== total;
          total = count;
          if (body.data.length === 0) break;
        }
        found = rows;
        whole = !moved && rows.size >= Math.min(size, total);
      }
      setAnswer({ query, status, size, rows: [...found.values()].slice(0, size), total, incomplete: !whole });
    } catch (err) {
      if (read !== newestRead.current) return;
      console.error('[device-tickets] the tickets could not be read', err);
      const shown = latest.current?.query === query ? latest.current : null;
      // An address can ask for several pages: what came before the failed one is shown.
      if (!shown && found.size > 0) setAnswer({ query, status, size: found.size, rows: [...found.values()].slice(0, size), total, incomplete: false });
      // Read again after an action, everything asked for is on screen already, only not fresh.
      setFailure({ query, size, error: loadErrorFromThrown(err) ?? undefined, stale: shown?.size === size });
    }
  }, [send, query, status, size]);

  useEffect(() => {
    void load();
    return () => {
      newestRead.current += 1;
      running.current?.abort();
    };
  }, [load]);

  // An action outlives the render that sent it: afterwards the filter of then may be another.
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const reload = useCallback(() => void latestLoad.current(), []);

  const patch = useCallback((id: string, change: Partial<TicketSummary> | null) => {
    setAnswer((now) => {
      // Another filter was chosen meanwhile: its rows and its total do not count this ticket.
      const old = now?.rows.find((row) => row.id === id);
      if (!now || !old) return now;
      const changed = change && { ...old, ...change };
      const stays = changed && (!change.status || holdsStatus(now.status, changed.status));
      return stays
        ? { ...now, rows: now.rows.map((row) => (row.id === id ? changed : row)) }
        : { ...now, rows: now.rows.filter((row) => row.id !== id), total: now.total - 1 };
    });
  }, []);

  const current = answer?.query === query ? answer : null;
  const failed = failure?.query === query && failure.size === size ? failure : null;
  return {
    tickets: current?.rows ?? null,
    total: current?.total ?? 0,
    growing: current !== null && current.size < size && !failed,
    error: failed?.error,
    stale: failed?.stale ?? false,
    incomplete: current?.incomplete ?? false,
    reload,
    patch,
  };
}
