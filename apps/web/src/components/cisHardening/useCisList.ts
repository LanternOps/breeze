import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useListUrlState, type ListUrlState } from '@/lib/useListUrlState';
import { usePagedRead, type PagedRead } from '../shared/list/usePagedRead';

/** The tabs of the CIS page, in the order they are shown; each is the head of the page's hash. */
export const CIS_TABS = ['compliance', 'baselines', 'remediations'] as const;
export type CisTab = (typeof CIS_TABS)[number];

export interface CisList<Row, F extends Record<string, readonly string[]>> {
  view: ListUrlState<F>;
  read: Pick<PagedRead<unknown>, 'error' | 'loading' | 'reload'>;
  /** Null until the first answer. */
  rows: Row[] | null;
  /** Null when the server did not count. */
  total: number | null;
  /** A search or a filter narrows the list. */
  narrowed: boolean;
}

/** One page of a CIS list: search, filters and paging happen on the server. */
export function useCisList<Row, F extends Record<string, readonly string[]>>({ path, filters, sort, refreshKey }: {
  path: string;
  /** Query parameters of the route, with the values they can have. */
  filters: F;
  sort?: string;
  refreshKey: number;
}): CisList<Row, F> {
  const org = useOrgScope();
  const view = useListUrlState({ tabs: CIS_TABS, filters, scope: org.status === 'resolved' ? orgScopeKey(org) : null });

  const params = new URLSearchParams({
    limit: String(view.pageSize),
    offset: String((view.page - 1) * view.pageSize),
  });
  if (sort) params.set('sort', sort);
  const search = view.search.trim();
  if (search) params.set('search', search);
  for (const [name, value] of Object.entries(view.filters)) if (value) params.set(name, value);
  if (org.orgId) params.set('orgId', org.orgId);

  const { answer, ...read } = usePagedRead<{ data?: Row[]; pagination?: { total?: number } }>(
    view.ready ? `${path}?${params.toString()}` : null,
    { scope: org.orgId ?? '', refresh: refreshKey },
  );
  return {
    view,
    read,
    rows: answer && (Array.isArray(answer.data) ? answer.data : []),
    total: answer?.pagination?.total ?? null,
    narrowed: search !== '' || Object.values(view.filters).some(Boolean),
  };
}
