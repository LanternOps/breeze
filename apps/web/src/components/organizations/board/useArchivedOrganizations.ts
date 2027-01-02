import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Organization } from '@/components/settings/organizationTypes';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import { fetchAllOrganizations } from '@/lib/fetchAllOrganizations';
import { useStableT } from '@/lib/i18n/useStableT';

/** Debounce for the search-driven refetch: a full page walk is real network
 *  work, slow enough to still be in flight when the next keystroke fires. */
export const ARCHIVED_SEARCH_DEBOUNCE_MS = 300;

export interface ArchivedOrganizationsApi {
  archivedOrgs: Organization[];
  /** Also while a new search waits for its read. */
  loading: boolean;
  error?: string;
  /** Mirrors the list endpoint's `archivedTruncated` (archived rows are capped at the page limit, not paginated). */
  truncated: boolean;
  /** True once any fetch has landed. */
  loaded: boolean;
  /** The archived organizations read without a search, or null before such a read. `truncated` = there are more. */
  all: { count: number; truncated: boolean } | null;
  /** Drop a row locally (after a restore) without waiting for a refetch. */
  remove: (orgId: string) => void;
  /** Reads again after an error. */
  retry: () => void;
}

/**
 * The Archived filter's rows. Fetched ONLY while `enabled` (the filter is
 * active) with `includeArchived=true` — deliberately not threaded through the
 * org store's page walk, which stays on the plain unarchived query every other
 * reader relies on. Walks every page (archived rows ride along on the LAST live
 * page only) and forwards `search` server-side, so an archived org past the
 * truncation cap stays reachable. A monotonic request id makes an older
 * response inert even when it resolves last.
 */
export function useArchivedOrganizations({ enabled, search }: { enabled: boolean; search: string }): ArchivedOrganizationsApi {
  const { t } = useTranslation('organizations');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [archivedOrgs, setArchivedOrgs] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [truncated, setTruncated] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [readAll, setReadAll] = useState<ArchivedOrganizationsApi['all']>(null);
  const requestIdRef = useRef(0);
  /** The search of the last read that ended, well or not; null before there is one. */
  const [answeredTerm, setAnsweredTerm] = useState<string | null>(null);
  const term = search.trim();
  const now = useRef({ enabled, term, running: false });
  now.current.enabled = enabled;
  now.current.term = term;

  const fetchArchived = useCallback(
    async (term: string) => {
      const requestId = ++requestIdRef.current;
      now.current.running = true;
      setLoading(true);
      setError(undefined);
      let wasTruncated = false;
      try {
        const all = await fetchAllOrganizations<Organization>(async (page, limit) => {
          const searchParam = term ? `&search=${encodeURIComponent(term)}` : '';
          const response = await fetchWithAuth(`/orgs/organizations?page=${page}&limit=${limit}&includeArchived=true${searchParam}`);
          if (!response.ok) {
            if (response.status === 401) {
              handleSessionExpired();
              return null;
            }
            throw new Error(stableT('orgBoard.archived.fetchError'));
          }
          const body = await response.json();
          // Present only on the page that carries the archived block; a page
          // that never looked must not overwrite a `true` from an earlier page.
          if (typeof body?.archivedTruncated === 'boolean') wasTruncated = body.archivedTruncated;
          return body;
        }, { order: 'server' });
        if (requestId !== requestIdRef.current || all === null) return;
        const rows = all.filter((org) => org.archived === true);
        setArchivedOrgs(rows);
        if (!term) setReadAll({ count: rows.length, truncated: wasTruncated });
        setTruncated(wasTruncated);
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
    [stableT],
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      void fetchArchived(term);
    }, ARCHIVED_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [enabled, term, fetchArchived]);

  const remove = useCallback((orgId: string) => {
    setArchivedOrgs((prev) => prev.filter((o) => o.id !== orgId));
    setReadAll((prev) => (prev ? { ...prev, count: Math.max(0, prev.count - 1) } : prev));
    // An answer on its way can still hold the organization: it is void, and asked for again.
    if (!now.current.running) return;
    if (now.current.enabled) {
      void fetchArchived(now.current.term);
      return;
    }
    requestIdRef.current += 1;
    now.current.running = false;
    setLoading(false);
  }, [fetchArchived]);

  const retry = useCallback(() => void fetchArchived(now.current.term), [fetchArchived]);
  /** The search is another one than the rows and the error are of; its read starts after the debounce. */
  const outdated = enabled && answeredTerm !== null && answeredTerm !== term;

  return { archivedOrgs, loading: loading || outdated, error: outdated ? undefined : error, truncated, loaded, all: readAll, remove, retry };
}
