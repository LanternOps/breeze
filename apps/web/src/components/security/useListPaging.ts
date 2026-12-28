import { useEffect, useRef } from 'react';
import type { Read } from '../shared/states';

export interface ListPage<T> {
  /** What identifies the list: its filters and organization, without the page. */
  listKey: string;
  page: number;
  goToPage: (page: number) => void;
  rowsOf: (data: T) => number;
  pagesOf: (data: T) => number;
}

/**
 * The pages of a list whose page is read on its own. The count of pages
 * outlives a page that could not be read, so that the pager still leads back.
 * A page past the last one is not an empty list: the last page is read instead.
 */
export function useListPaging<T, R extends Read<T> & { busy?: boolean }>(
  read: R,
  { listKey, page, goToPage, rowsOf, pagesOf }: ListPage<T>,
): { read: R; totalPages: number; known: T | null } {
  const kept = useRef<{ listKey: string; data: T } | null>(null);
  // While `busy`, the data is the answer to an earlier question.
  const answer = read.busy ? null : read.data;
  if (answer !== null) kept.current = { listKey, data: answer };
  const known = kept.current?.listKey === listKey ? kept.current.data : null;
  const totalPages = known === null ? 1 : Math.max(1, pagesOf(known));
  const gone = answer !== null && rowsOf(answer) === 0 && page > totalPages;
  useEffect(() => {
    if (gone) goToPage(totalPages);
  }, [gone, totalPages]);
  // "Nothing" said of an earlier question says nothing of this one.
  const unknown = gone || (read.busy === true && read.data !== null && rowsOf(read.data) === 0);
  return { read: unknown ? { ...read, data: null, loading: true, busy: false } : read, totalPages, known };
}
