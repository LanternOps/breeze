import { useEffect, useRef } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import { readBody, useRead } from '../states/useRead';
import type { LoadError } from '../states/loadError';

export interface PagedRead<T> {
  /** The latest answer; while another page or filter loads, the one before it. */
  answer: T | null;
  error: LoadError | null;
  loading: boolean;
  reload(): void;
}

/**
 * Reads one page of a list. The rows stay while the next page of the same
 * `scope` (organization) loads, so the pager does not vanish under the pointer;
 * the rows of another scope, or from before a failure, are never shown.
 */
export function usePagedRead<T>(
  /** Null reads nothing yet. */
  url: string | null,
  { scope, refresh = 0 }: { scope: string; refresh?: number },
): PagedRead<T> {
  const read = useRead<T>(
    url === null ? null : JSON.stringify([scope, refresh, url]),
    async (_key, signal) => readBody<T>(await fetchWithAuth(url!, { signal })),
  );
  const kept = useRef<{ scope: string; answer: T } | null>(null);
  useEffect(() => {
    if (read.data !== null) kept.current = { scope, answer: read.data };
    else if (read.error) kept.current = null;
  }, [read.data, read.error, scope]);

  const before = read.error === null && kept.current?.scope === scope ? kept.current.answer : null;
  return { answer: read.data ?? before, error: read.error, loading: read.loading, reload: read.reload };
}
