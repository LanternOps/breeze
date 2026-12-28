import { useCallback, useMemo } from 'react';
import { useHashParam } from '@/lib/useHashParam';
import { SEARCH_MAX_LENGTH } from './usePagedBillingList';

export interface ListSort<K extends string> { key: K; dir: 'asc' | 'desc' }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (value: string) => {
  const at = DAY.test(value) ? Date.parse(value) : Number.NaN;
  // 30 February is read as 2 March: only a day that is itself again is one.
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(value) ? value : '';
};

/**
 * The status, dates, search and order of a billing list inside an
 * organization's record, in the address as `<prefix>.status` … beside the open
 * tab and the choices of the lists around it. The list's own page keeps its own,
 * unprefixed keys and does not use this.
 */
export function useRecordListAddress<K extends string>(prefix: string, sortKeys: readonly K[]) {
  const [status, setStatus] = useHashParam(`${prefix}.status`);
  const [from, setFrom] = useHashParam(`${prefix}.from`);
  const [to, setTo] = useHashParam(`${prefix}.to`);
  const [search, setSearch] = useHashParam(`${prefix}.q`);
  const [order, setOrder] = useHashParam(`${prefix}.sort`);

  /** As the list's own page has them in its address: its reader checks the status. */
  const filters = useMemo(
    () => new URLSearchParams({ status, from: day(from), to: day(to) }).toString(),
    [status, from, to],
  );
  const setFilters = useCallback((next: { status: string; from?: string; to?: string }) => {
    setStatus(next.status);
    setFrom(next.from ?? '');
    setTo(next.to ?? '');
  }, [setStatus, setFrom, setTo]);

  const sort = useMemo<ListSort<K> | null>(() => {
    const [name, dir, more] = order.split('.');
    const key = sortKeys.find((k) => k === name);
    return key && more === undefined && (dir === 'asc' || dir === 'desc') ? { key, dir } : null;
  }, [order, sortKeys]);
  const setSort = useCallback((next: ListSort<K>) => setOrder(`${next.key}.${next.dir}`), [setOrder]);

  return { filters, setFilters, search: search.slice(0, SEARCH_MAX_LENGTH), setSearch, sort, setSort };
}
