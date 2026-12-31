import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Organization } from '@/components/settings/organizationTypes';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { fetchAllOrganizations } from '@/lib/fetchAllOrganizations';
import { useStableT } from '@/lib/i18n/useStableT';

/** Debounce for the search-driven refetch, same rationale as the archived hook. */
export const STATUS_FILTERED_SEARCH_DEBOUNCE_MS = 300;

export interface StatusFilteredOrganizationsApi {
  orgs: Organization[];
  /** Also while a new search waits for its read. */
  loading: boolean;
  error?: string;
  /** True once any fetch has landed. */
  loaded: boolean;
  /** Reads again after an error. */
  retry: () => void;
}

/**
 * The rows a status filter asks for beyond the board's default visible set
 * (active/trial). Fetched ONLY while `enabled` (the filter references such a
 * status) with `status=<asked>` — the partner's accessible set covers
 * active/trial only, so a suspended (or churned/offboarding) row is otherwise
 * invisible and its filter chip matches nothing. Mirrors
 * `useArchivedOrganizations`: a monotonic request id makes an older response
 * inert even when it resolves last, and `search` rides along server-side.
 */
export function useStatusFilteredOrganizations({
  enabled,
  statuses,
  search,
}: {
  enabled: boolean;
  statuses: string[];
  search: string;
}): StatusFilteredOrganizationsApi {
  const { t } = useTranslation('organizations');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const requestIdRef = useRef(0);
  /** The search of the last read that ended, well or not; null before there is one. */
  const [answeredTerm, setAnsweredTerm] = useState<string | null>(null);
  const term = search.trim();
  const now = useRef({ enabled, term, running: false });
  now.current.enabled = enabled;
  now.current.term = term;
  const statusParam = statuses.join(',');

  const fetchStatusFiltered = useCallback(
    async (term: string) => {
      const requestId = ++requestIdRef.current;
      now.current.running = true;
      setLoading(true);
      setError(undefined);
      try {
        const all = await fetchAllOrganizations<Organization>(async (page, limit) => {
          const searchParam = term ? `&search=${encodeURIComponent(term)}` : '';
          const response = await fetchWithAuth(`/orgs/organizations?page=${page}&limit=${limit}&status=${encodeURIComponent(statusParam)}${searchParam}`);
          if (!response.ok) {
            if (response.status === 401) {
              handleSessionExpired();
              return null;
            }
            throw new Error(stableT('orgBoard.errors.generic'));
          }
          return response.json();
        }, { order: 'server' });
        if (requestId !== requestIdRef.current || all === null) return;
        setOrgs(all);
        setLoaded(true);
      } catch (err) {
        if (requestId !== requestIdRef.current) return;
        setError(err instanceof Error ? err.message : stableT('orgBoard.errors.generic'));
      } finally {
        if (requestId === requestIdRef.current) {
          now.current.running = false;
          setAnsweredTerm(term);
          setLoading(false);
        }
      }
    },
    [stableT, statusParam],
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      void fetchStatusFiltered(term);
    }, STATUS_FILTERED_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [enabled, term, fetchStatusFiltered]);

  const retry = useCallback(() => void fetchStatusFiltered(now.current.term), [fetchStatusFiltered]);
  /** The search is another one than the rows and the error are of; its read starts after the debounce. */
  const outdated = enabled && answeredTerm !== null && answeredTerm !== term;

  return { orgs, loading: loading || outdated, error: outdated ? undefined : error, loaded, retry };
}
