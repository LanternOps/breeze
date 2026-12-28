import { fetchWithAuth } from '../../../stores/auth';
import { i18n } from '../../../lib/i18n';
import type { ListLoadError, ListQueryState, ListSource, Page } from '../../shared/list/types';
import { policyStatusesFromFilter, supportsSoftwareTitleFilter } from './titleFilterQuery';
import {
  SOFTWARE_TITLE_SORT_KEYS,
  type SoftwareTitleQuery,
  type SoftwareTitleRow,
  type SoftwareTitleSortKey,
} from './types';

export interface SoftwareTitleSourceOptions {
  orgId: string | null;
  siteId: string | null;
}

export type SoftwareTitleSource = Extract<ListSource<SoftwareTitleRow, SoftwareTitleQuery>, { kind: 'server' }>;

export const DEFAULT_SOFTWARE_TITLE_SORT = { key: 'deviceCount', dir: 'desc' } as const;

function isSortKey(key: string): key is SoftwareTitleSortKey {
  return (SOFTWARE_TITLE_SORT_KEYS as readonly string[]).includes(key);
}

function failedToLoad(): string {
  return i18n.t('policies:software.softwareInventory.failedToLoadSoftwareInventory');
}

export function createSoftwareTitleSource(opts: SoftwareTitleSourceOptions): SoftwareTitleSource {
  return {
    kind: 'server',
    supports: supportsSoftwareTitleFilter,
    toServerQuery(state: ListQueryState): SoftwareTitleQuery {
      const sort =
        state.sort && isSortKey(state.sort.key)
          ? { by: state.sort.key, order: state.sort.dir }
          : { by: DEFAULT_SOFTWARE_TITLE_SORT.key, order: DEFAULT_SOFTWARE_TITLE_SORT.dir };
      const policyStatus = policyStatusesFromFilter(state.filter);
      return {
        orgId: opts.orgId,
        ...(opts.siteId ? { siteId: opts.siteId } : {}),
        ...(state.search !== '' ? { search: state.search } : {}),
        ...(policyStatus.length > 0 ? { policyStatus } : {}),
        sort,
        limit: state.pageSize,
        offset: (state.page - 1) * state.pageSize,
      };
    },
    async load(q, signal): Promise<Page<SoftwareTitleRow>> {
      const params = new URLSearchParams({
        limit: String(q.limit),
        offset: String(q.offset),
        sortBy: q.sort.by,
        sortOrder: q.sort.order,
      });
      if (q.search) params.set('search', q.search);
      if (q.siteId) params.set('siteId', q.siteId);
      if (q.orgId) params.set('orgId', q.orgId);
      for (const status of q.policyStatus ?? []) params.append('policyStatus', status);

      let res: Response;
      try {
        res = await fetchWithAuth(`/software-inventory?${params}`, { signal });
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError') throw err;
        const failure: ListLoadError = { kind: 'network', message: failedToLoad() };
        throw failure;
      }
      if (!res.ok) {
        let failure: ListLoadError;
        if (q.siteId && res.status === 403) {
          failure = { kind: 'forbidden', message: i18n.t('common:shared.siteScope.forbidden') };
        } else if (q.siteId && res.status === 404) {
          failure = { kind: 'invalid', message: i18n.t('common:shared.siteScope.notFound') };
        } else if (res.status === 403) {
          failure = { kind: 'forbidden', message: '' };
        } else {
          failure = { kind: res.status === 400 ? 'invalid' : 'network', message: failedToLoad() };
        }
        throw failure;
      }
      let json: { data?: unknown; pagination?: { total?: unknown } } | null;
      try {
        json = await res.json();
      } catch {
        const failure: ListLoadError = { kind: 'network', message: failedToLoad() };
        throw failure;
      }
      // An answer without a list says nothing about the software: not "none collected yet".
      if (!Array.isArray(json?.data)) {
        const failure: ListLoadError = { kind: 'network', message: failedToLoad() };
        throw failure;
      }
      return {
        rows: json.data as SoftwareTitleRow[],
        total: typeof json.pagination?.total === 'number' ? json.pagination.total : null,
      };
    },
  };
}
