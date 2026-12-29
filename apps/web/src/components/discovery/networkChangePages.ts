import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromStatus } from '../shared/states';
import { mapNetworkBaseline, mapNetworkChangeEvent, type NetworkBaseline, type NetworkChangeEvent } from './networkTypes';

/** The most rows the network routes give in one read, and the most events one bulk acknowledgement takes. */
export const CHANGES_PAGE_SIZE = 200;

export interface LoadedRows<Row> {
  /** The filters these rows were read with. */
  key: string;
  rows: Row[];
  /** How many rows the route has given so far: where the next page starts. */
  read: number;
  /** How many match in all; null when the route did not say. */
  total: number | null;
  more: boolean;
}

export type LoadedChanges = LoadedRows<NetworkChangeEvent>;
export type LoadedBaselines = LoadedRows<NetworkBaseline>;

interface PagedList<Row> {
  path: string;
  map: (raw: unknown) => Row | null;
}

const CHANGES: PagedList<NetworkChangeEvent> = { path: '/network/changes', map: mapNetworkChangeEvent };
const BASELINES: PagedList<NetworkBaseline> = { path: '/network/baselines', map: mapNetworkBaseline };

/** Rows moved on while the pages were read: one can come twice, and is shown once. */
function uniqueById<Row extends { id: string }>(rows: Row[]): Row[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/** How often a read starts again because the list changed under it. After that the last answer stands. */
const MAX_RESTARTS = 2;

/**
 * Reads the rows from `from` to `until`, page by page. Null when the total
 * moved between two pages: they do not join up then, and a row could be
 * missed. Throws a `LoadError`, or null for an ended session.
 */
async function readPages<Row extends { id: string }>(
  list: PagedList<Row>, key: string, from: number, until: number, mayMove: boolean,
): Promise<LoadedRows<Row> | null> {
  const rows: Row[] = [];
  let read = from;
  let total: number | null = null;
  let more = true;
  while (more && read < until) {
    const params = new URLSearchParams(key);
    params.set('limit', String(CHANGES_PAGE_SIZE));
    if (read > 0) params.set('offset', String(read));
    const response = await fetchWithAuth(`${list.path}?${params.toString()}`);
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw loadErrorFromStatus(response.status, payload);

    const page: unknown[] | null = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null;
    if (!page) throw new Error(`${list.path} came without a list`);
    for (const raw of page) {
      const row = list.map(raw);
      if (row) rows.push(row);
    }
    read += page.length;
    const before: number | null = total;
    total = typeof payload?.pagination?.total === 'number' ? payload.pagination.total : null;
    if (!mayMove && read > from + page.length && total !== before) return null;
    more = page.length > 0 && (total === null ? page.length === CHANGES_PAGE_SIZE : read < total);
  }
  return { key, rows: uniqueById(rows), read, total, more };
}

/** The list from its start, at least `length` rows long when there are as many. */
async function readRows<Row extends { id: string }>(list: PagedList<Row>, key: string, length: number): Promise<LoadedRows<Row>> {
  for (let restarts = 0; ; restarts++) {
    const loaded = await readPages(list, key, 0, Math.max(length, CHANGES_PAGE_SIZE), restarts >= MAX_RESTARTS);
    if (loaded) return loaded;
  }
}

/**
 * The list with its next page. When the total moved since the last page, the
 * pages no longer join up and a row could be missed, so all are read again.
 */
async function readMoreRows<Row extends { id: string }>(list: PagedList<Row>, loaded: LoadedRows<Row>): Promise<LoadedRows<Row>> {
  const until = loaded.read + CHANGES_PAGE_SIZE;
  const next = await readPages(list, loaded.key, loaded.read, until, false);
  if (!next || next.total !== loaded.total) return readRows(list, loaded.key, until);
  return { ...next, rows: uniqueById([...loaded.rows, ...next.rows]) };
}

export const readChanges = (key: string, length = CHANGES_PAGE_SIZE) => readRows(CHANGES, key, length);
export const readMoreChanges = (loaded: LoadedChanges) => readMoreRows(CHANGES, loaded);
export const readBaselines = (key: string, length = CHANGES_PAGE_SIZE) => readRows(BASELINES, key, length);
export const readMoreBaselines = (loaded: LoadedBaselines) => readMoreRows(BASELINES, loaded);
