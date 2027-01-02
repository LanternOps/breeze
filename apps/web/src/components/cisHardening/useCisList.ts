import { useEffect, useMemo, useRef } from 'react';
import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useListUrlState, type FilterValues, type ListUrlState } from '@/lib/useListUrlState';
import { fetchWithAuth } from '@/stores/auth';
import { parsePagedAnswer, usePagedRead, type PagedAnswer, type PagedRead } from '../shared/list/usePagedRead';
import { readBody, useRead, type Read } from '../shared/states';
import type { Baseline } from './types';

/** The tabs of the CIS page, in the order they are shown; each is the head of the page's hash. */
export const CIS_TABS = ['compliance', 'baselines', 'remediations'] as const;
export type CisTab = (typeof CIS_TABS)[number];

export const OS_TYPES = ['windows', 'macos', 'linux'] as const;

// Stable API status values (cis_remediation_status). Filter options and row
// badges both label a value via `status.<value>`, so the two can't drift (#9929).
export const REMEDIATION_STATUSES = [
  'pending_approval',
  'queued',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
] as const;

/** The bands of a score, as the rows colour them. */
export const SCORE_BANDS = {
  low: { maxScore: '59' },
  medium: { minScore: '60', maxScore: '79' },
  high: { minScore: '80' },
} as const;
export type ScoreBand = keyof typeof SCORE_BANDS;
export const SCORE_BAND_NAMES = Object.keys(SCORE_BANDS) as ScoreBand[];

const isGuid = (value: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

/**
 * The filters of each tab, as keys of the page's hash. Each is the query
 * parameter of the route with that name, but for `score`, which names a band.
 */
export const CIS_FILTERS = {
  compliance: { osType: OS_TYPES, score: SCORE_BAND_NAMES, baselineId: isGuid },
  baselines: { active: ['true', 'false'] },
  remediations: { status: REMEDIATION_STATUSES },
} as const;

export interface CisList<Row, F extends FilterValues> {
  view: ListUrlState<F>;
  read: Pick<PagedRead<unknown>, 'error' | 'loading' | 'reload'>;
  /** Null until the first answer. */
  rows: Row[] | null;
  /** Null until the first answer. */
  total: number | null;
  /** A search or a filter narrows the list. */
  narrowed: boolean;
}

/** One page of a CIS list: search, filters and paging happen on the server. */
export function useCisList<Row, F extends FilterValues>({ path, filters, sort, refreshKey }: {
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
  for (const [name, value] of Object.entries(view.filters)) {
    if (!value) continue;
    const query = name === 'score' ? SCORE_BANDS[value as ScoreBand] : { [name]: value as string };
    for (const [key, part] of Object.entries(query)) params.set(key, part);
  }
  if (org.orgId) params.set('orgId', org.orgId);

  const { answer, ...read } = usePagedRead<PagedAnswer<Row>>(
    view.ready ? `${path}?${params.toString()}` : null,
    { scope: org.orgId ?? '', refresh: refreshKey, parse: parsePagedAnswer },
  );
  return {
    view,
    read,
    rows: answer?.data ?? null,
    total: answer?.pagination.total ?? null,
    narrowed: search !== '' || Object.values(view.filters).some(Boolean),
  };
}

/** The most rows `GET /cis/baselines` gives in one answer. */
const BASELINES_PER_READ = 200;

/** Reads every baseline of an organization, or of all in view, active or not. */
export async function readCisBaselines(orgId: string | null, signal?: AbortSignal): Promise<Baseline[]> {
  const baselines: Baseline[] = [];
  for (;;) {
    const params = new URLSearchParams({ limit: String(BASELINES_PER_READ), offset: String(baselines.length) });
    if (orgId) params.set('orgId', orgId);
    const page = parsePagedAnswer<PagedAnswer<Baseline>>(await readBody(await fetchWithAuth(`/cis/baselines?${params}`, { signal })));
    if (!page) throw new Error('An answer in a shape the CIS baselines cannot be read from');
    baselines.push(...page.data);
    if (page.data.length === 0 || baselines.length >= page.pagination.total) return baselines;
  }
}

/** Every baseline of the organization in view, active or not, for a picker and for a link to one. */
export function useCisBaselines(refreshKey: number): Read<Baseline[]> {
  const org = useOrgScope();
  const read = useRead(
    org.status === 'resolved' ? orgScopeKey(org) : null,
    (_key, signal) => readCisBaselines(org.orgId, signal),
    // All pages, one after the other.
    { keepOnFailure: () => true, timeoutMs: 60_000 },
  );
  // What is shown stays while the page's counts and lists are read again.
  const { reload } = read;
  const readFor = useRef(refreshKey);
  useEffect(() => {
    if (readFor.current === refreshKey) return;
    readFor.current = refreshKey;
    reload();
  }, [refreshKey, reload]);
  return read;
}

/** The most rows `GET /cis/remediations` gives in one answer. */
const REQUESTS_PER_READ = 200;

/** The devices whose request for this check waits for approval. Null: not known, also when the answer does not hold them all. */
export function useWaitingDevices(baselineId: string, checkId: string, refreshKey: number): { waiting: ReadonlySet<string> | null; loading: boolean } {
  const { orgId } = useOrgScope();
  // The search takes a part of a check id, so the rows are compared.
  const params = new URLSearchParams({ status: 'pending_approval', baselineId, search: checkId, limit: String(REQUESTS_PER_READ) });
  if (orgId) params.set('orgId', orgId);
  const { answer, loading } = usePagedRead<PagedAnswer<{ deviceId: string; checkId: string }>>(
    `/cis/remediations?${params.toString()}`,
    { scope: JSON.stringify([orgId, baselineId, checkId]), refresh: refreshKey, parse: parsePagedAnswer },
  );
  const waiting = useMemo(
    () => (answer && answer.pagination.total <= answer.data.length
      ? new Set(answer.data.filter((row) => row.checkId === checkId).map((row) => row.deviceId))
      : null),
    [answer, checkId],
  );
  return { waiting, loading };
}
