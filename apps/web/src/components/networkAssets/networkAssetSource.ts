// The requests of the network asset list: a page of `GET /network/assets`, the
// numbers of `GET /network/assets/summary`, and which filters the server takes.
import { useEffect, useRef } from 'react';
import type { NetworkAssetListRow, NetworkAssetSummary } from '@breeze/shared';
import { extractApiError } from '@/lib/apiError';
import { fetchWithAuth } from '@/stores/auth';
import type { FilterSupports } from '../shared/filter/types';
import type { ListLoadError, ListSource } from '../shared/list/types';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody, useRead, type Read } from '../shared/states/useRead';
import { networkAssetFilterSupports } from './networkAssetFilters';

/** The whole request: what "read this page again" asks for is what was asked before. */
export type NetworkAssetQuery = { url: string };

// The defaults and limits of `networkAssetListQuerySchema`.
const DEFAULT_SORT = { key: 'lastSeen', dir: 'desc' } as const;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE = 10_000;
const MAX_SEARCH = 200;

const withParams = (path: string, params: URLSearchParams) => (params.size > 0 ? `${path}?${params}` : path);

/** The search as the server takes it. Cutting can leave half of a character, which it refuses. */
const searchText = (raw: string) => raw.trim().slice(0, MAX_SEARCH).replace(/[\0\p{Surrogate}]/gu, '').trim();

/** Which filters the server takes. */
export const networkAssetSupports: FilterSupports = networkAssetFilterSupports('api');

const failure = (kind: ListLoadError['kind'], message = ''): ListLoadError => ({ kind, message });

/** A failed answer as the list shows it. A 404, an API without this route, can be over after its update: `network` has Retry. */
function refusal(status: number, body: unknown): ListLoadError {
  if (status === 403) return failure('forbidden');
  if (status === 503 && (body as { code?: unknown } | null)?.code === 'LIST_QUERY_TIMEOUT') return failure('timeout');
  if (status === 400) return failure('invalid', extractApiError(body, ''));
  return failure('network');
}

/** An abort and an ended session pass as they are: the list draws nothing for them. */
function thrown(err: unknown): unknown {
  return loadErrorFromThrown(err) === null ? err : failure('network');
}

export function networkAssetSource(o: {
  orgId: string | null;
  siteId: string | null;
  monitored?: true;
}): Extract<ListSource<NetworkAssetListRow, NetworkAssetQuery>, { kind: 'server' }> {
  return {
    kind: 'server',
    supports: networkAssetSupports,
    toServerQuery({ filter, search, sort, page, pageSize, includeTotal }) {
      const params = new URLSearchParams();
      if (o.orgId) params.set('orgId', o.orgId);
      if (o.siteId) params.set('siteId', o.siteId);
      if (o.monitored) params.set('monitored', 'true');
      const text = searchText(search);
      if (text) params.set('search', text);
      if (filter && filter.conditions.length > 0) params.set('filter', JSON.stringify(filter));
      if (sort && sort.key !== DEFAULT_SORT.key) params.set('sortBy', sort.key);
      if (sort && sort.dir !== DEFAULT_SORT.dir) params.set('sortDir', sort.dir);
      if (page > 1) params.set('page', String(Math.min(page, MAX_PAGE)));
      if (pageSize !== DEFAULT_PAGE_SIZE) params.set('limit', String(pageSize));
      if (includeTotal === false) params.set('includeTotal', 'false');
      return { url: withParams('/network/assets', params) };
    },
    async load({ url }, signal) {
      let res: Response;
      let body: { data?: unknown; total?: unknown } | null;
      try {
        // The URL holds the organization or, with All organizations, none: a switch in between must not add one.
        res = await fetchWithAuth(url, { signal, skipOrgIdInjection: true });
        body = await res.json().catch((err: unknown) => {
          if (signal.aborted || loadErrorFromThrown(err) === null) throw err;
          return null;
        });
      } catch (err) {
        throw thrown(err);
      }
      // The auth redirect takes over.
      if (res.status === 401) throw null;
      if (!res.ok) throw refusal(res.status, body);
      // An answer without a list says nothing about the assets: not "none yet".
      if (!Array.isArray(body?.data)) throw failure('network');
      return { rows: body.data as NetworkAssetListRow[], total: typeof body.total === 'number' ? body.total : null };
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Whether the answer holds the numbers and lists the page reads; an older or broken one must not count as zeros. */
function isSummary(value: unknown): value is NetworkAssetSummary {
  if (!isRecord(value)) return false;
  const { total, approval, monitoring, pendingByType, sites, profiles, networks } = value;
  const numbers = (record: unknown, keys: readonly string[]) => isRecord(record) && keys.every((key) => typeof record[key] === 'number');
  return typeof total === 'number'
    && numbers(approval, ['pending', 'approved', 'dismissed'])
    && numbers(monitoring, ['configured', 'active', 'paused', 'attention'])
    && [pendingByType, sites, profiles, networks].every(Array.isArray);
}

/** The numbers above the list and the choices of its filters. A new `refreshToken` reads them again in place. */
export function useNetworkAssetSummary({ orgId, siteId, profileId, refreshToken }: {
  orgId: string | null;
  siteId: string | null;
  profileId?: string;
  refreshToken: number;
}): Read<NetworkAssetSummary> {
  const params = new URLSearchParams();
  if (orgId) params.set('orgId', orgId);
  if (siteId) params.set('siteId', siteId);
  if (profileId) params.set('profileId', profileId);
  const key = withParams('/network/assets/summary', params);

  const read = useRead<NetworkAssetSummary>(key, async (url, signal) => {
    const body = await readBody<{ data?: unknown } | null>(await fetchWithAuth(url, { signal, skipOrgIdInjection: true }));
    if (!isSummary(body?.data)) {
      const error: LoadError = { kind: 'error', retryable: true };
      throw error;
    }
    return body.data;
  }, { keepOnFailure: () => true });

  const { reload } = read;
  const last = useRef({ key, refreshToken });
  useEffect(() => {
    const before = last.current;
    last.current = { key, refreshToken };
    // Another key is read on its own account.
    if (before.key === key && before.refreshToken !== refreshToken) reload();
  }, [key, refreshToken, reload]);
  return read;
}
