import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromStatus } from '../shared/states';
import { mapNetworkChangeEvent, type NetworkChangeEvent } from './networkTypes';

/** The most events the route gives in one read, and takes in one bulk acknowledgement. */
export const CHANGES_PAGE_SIZE = 200;

export interface LoadedChanges {
  /** The filters these rows were read with. */
  key: string;
  rows: NetworkChangeEvent[];
  /** How many events the route has given so far: where the next page starts. */
  read: number;
  /** How many match in all; null when the route did not say. */
  total: number | null;
  more: boolean;
}

/** Rows moved on while the pages were read: one can come twice, and is shown once. */
function uniqueById(rows: NetworkChangeEvent[]): NetworkChangeEvent[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/** Reads the events from `from` to `until`, page by page. Throws a `LoadError`, or null for an ended session. */
async function readPages(key: string, from: number, until: number): Promise<LoadedChanges> {
  const rows: NetworkChangeEvent[] = [];
  let read = from;
  let total: number | null = null;
  let more = true;
  while (more && read < until) {
    const params = new URLSearchParams(key);
    params.set('limit', String(CHANGES_PAGE_SIZE));
    if (read > 0) params.set('offset', String(read));
    const response = await fetchWithAuth(`/network/changes?${params.toString()}`);
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw loadErrorFromStatus(response.status, payload);

    const page: unknown[] | null = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null;
    if (!page) throw new Error('Network changes came without a list');
    for (const raw of page) {
      const row = mapNetworkChangeEvent(raw);
      if (row) rows.push(row);
    }
    read += page.length;
    total = typeof payload?.pagination?.total === 'number' ? payload.pagination.total : null;
    more = page.length > 0 && (total === null ? page.length === CHANGES_PAGE_SIZE : read < total);
  }
  return { key, rows: uniqueById(rows), read, total, more };
}

/** The list from its start, at least `length` events long when there are as many. */
export function readChanges(key: string, length = CHANGES_PAGE_SIZE): Promise<LoadedChanges> {
  return readPages(key, 0, Math.max(length, CHANGES_PAGE_SIZE));
}

/**
 * The list with its next page. When the total moved since the last page, the
 * pages no longer join up and an event could be missed, so all are read again.
 */
export async function readMoreChanges(loaded: LoadedChanges): Promise<LoadedChanges> {
  const until = loaded.read + CHANGES_PAGE_SIZE;
  const next = await readPages(loaded.key, loaded.read, until);
  if (next.total !== loaded.total) return readChanges(loaded.key, until);
  return { ...next, rows: uniqueById([...loaded.rows, ...next.rows]) };
}
