import { useCallback, useRef } from 'react';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { readMonitoringFilters, writeMonitoringFilters, type MonitoringFilters } from './monitoringHash';

/**
 * The filters of the Network page, kept in the address so Reload, Back and a
 * copied link show the same rows. Read on the first render already: the tabs
 * are drawn only after the page has read the hash in the browser, and a list
 * must not ask for the unfiltered rows first.
 */
export function useMonitoringFilters(): [MonitoringFilters, (patch: MonitoringFilters) => void] {
  const first = useRef<MonitoringFilters | null>(null);
  first.current ??= readMonitoringFilters(typeof window === 'undefined' ? '' : window.location.hash);
  const [filters, setFilters] = useHashState<MonitoringFilters>(first.current, readMonitoringFilters);

  const change = useCallback((patch: MonitoringFilters) => {
    const { pathname, search, hash } = window.location;
    const next = writeMonitoringFilters(hash, patch);
    replaceUrl(`${pathname}${search}${next}`);
    setFilters(readMonitoringFilters(next));
  }, [setFilters]);

  return [filters, change];
}
