import { useEffect, useRef } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import { lastPage } from './ListPager';
import { readBody, useRead } from '../states/useRead';
import type { LoadError } from '../states/loadError';

/**
 * The page a pager shows. While another page loads, `total` is still that of
 * the rows on screen, so it must not call the page asked for "past the end".
 */
export function shownPage(page: number, pageSize: number, total: number | null, loading: boolean): number {
  return loading && total !== null ? Math.min(page, lastPage(total, pageSize)) : page;
}

export const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export interface PagedAnswer<Row> {
  data: Row[];
  pagination: { total: number };
}

/** The body of a paged list, or null for one without rows or without their total. */
export function parsePagedAnswer<T extends PagedAnswer<unknown>>(body: unknown): T | null {
  const { data, pagination } = (body ?? {}) as { data?: unknown; pagination?: { total?: unknown } | null };
  return Array.isArray(data) && isCount(pagination?.total) ? (body as T) : null;
}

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
  { scope, refresh = 0, parse }: {
    scope: string;
    refresh?: number;
    /** The answer, or null for a body it cannot be read from: that is a failed read. */
    parse(body: unknown): T | null;
  },
): PagedRead<T> {
  const read = useRead<T>(
    url === null ? null : JSON.stringify([scope, refresh, url]),
    async (_key, signal) => {
      const answer = parse(await readBody<unknown>(await fetchWithAuth(url!, { signal })));
      if (answer === null) throw new Error(`An answer in a shape the list cannot read: ${url}`);
      return answer;
    },
  );
  const kept = useRef<{ scope: string; answer: T } | null>(null);
  useEffect(() => {
    if (read.data !== null) kept.current = { scope, answer: read.data };
    else if (read.error) kept.current = null;
  }, [read.data, read.error, scope]);

  const before = read.error === null && kept.current?.scope === scope ? kept.current.answer : null;
  return { answer: read.data ?? before, error: read.error, loading: read.loading, reload: read.reload };
}
