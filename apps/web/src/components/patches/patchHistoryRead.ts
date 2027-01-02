// How a device's patch history is read: the server gives at most 100 rows in
// one answer, newest first, and no single operation.
import { fetchWithAuth } from '../../stores/auth';
import type { ListQueryState } from '../shared/list';
import { readBody } from '../shared/states';
import { valueOfField } from './oneValueFilter';
import type { PatchHistoryEntry } from './patchHistory';

/** The most rows that the server gives in one answer. */
export const SERVER_LIMIT = 100;

export interface HistoryQuery { limit: number; offset: number; filters: string }
export interface HistoryPage { rows: PatchHistoryEntry[]; total: number; /** The history changed between the parts of this page, twice. */ changed: boolean }

export function toServerQuery({ page, pageSize, filter }: ListQueryState): HistoryQuery {
  const filters = new URLSearchParams();
  for (const key of ['type', 'status'] as const) {
    const value = valueOfField(filter, key);
    if (value !== null) filters.set(key, value);
  }
  return { limit: pageSize, offset: (page - 1) * pageSize, filters: filters.toString() };
}

async function readPart(deviceId: string, { limit, offset, filters }: HistoryQuery, signal: AbortSignal): Promise<{ rows: PatchHistoryEntry[]; total: number }> {
  const query = `limit=${limit}&offset=${offset}${filters && `&${filters}`}`;
  const body = await readBody<any>(await fetchWithAuth(`/devices/${deviceId}/patches/history?${query}`, { signal }));
  const data = body?.data ?? body;
  const rows = data?.history ?? data;
  if (!Array.isArray(rows)) throw new Error('patch history: the answer has no list');
  return { rows, total: typeof data?.total === 'number' ? data.total : rows.length };
}

async function readParts(deviceId: string, query: HistoryQuery, signal: AbortSignal): Promise<HistoryPage> {
  const rows = new Map<string, PatchHistoryEntry>();
  const end = query.offset + query.limit;
  let { offset } = query;
  let total: number | null = null;
  let changed = false;
  do {
    const part = await readPart(deviceId, { ...query, offset, limit: Math.min(SERVER_LIMIT, end - offset) }, signal);
    // An operation that started moves a row from one part into the next; one that left the filter takes a row out between them.
    if ((total !== null && part.total !== total) || part.rows.some((row) => rows.has(row.id))) changed = true;
    for (const row of part.rows) if (!rows.has(row.id)) rows.set(row.id, row);
    total = part.total;
    offset += SERVER_LIMIT;
  } while (offset < end && offset < total);
  return { rows: [...rows.values()], total, changed };
}

/** One page of the list. When its parts do not fit together, it is read once more. */
export async function readHistoryPage(deviceId: string, query: HistoryQuery, signal: AbortSignal): Promise<HistoryPage> {
  const page = await readParts(deviceId, query, signal);
  return page.changed && !signal.aborted ? readParts(deviceId, query, signal) : page;
}

/** The operation among the newest of the device, whatever the list is filtered by; null when it is not one of them. */
export async function readOperation(deviceId: string, id: string, signal: AbortSignal): Promise<PatchHistoryEntry | null> {
  const { rows } = await readPart(deviceId, { limit: SERVER_LIMIT, offset: 0, filters: '' }, signal);
  return rows.find((row) => row.id === id) ?? null;
}
