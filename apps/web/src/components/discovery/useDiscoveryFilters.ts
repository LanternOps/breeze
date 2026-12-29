import { useCallback, useRef } from 'react';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import {
  parseDiscoveryHash,
  readDiscoveryFilters,
  writeDiscoveryFilters,
  type DiscoveryFilters,
  type DiscoveryTab,
} from './discoveryHash';

function currentHash(): string {
  return typeof window === 'undefined' ? '' : window.location.hash;
}

/**
 * The filters of one Discovery tab, kept in the address so Reload, Back and a
 * copied link show the same rows. Read on the first render already: a tab is
 * drawn only after the page has read the hash in the browser, and a list must
 * not ask for the unfiltered rows first.
 */
export function useDiscoveryFilters(tab: DiscoveryTab): [DiscoveryFilters, (patch: DiscoveryFilters) => void] {
  const shown = useRef<DiscoveryFilters | null>(null);
  shown.current ??= readDiscoveryFilters(currentHash(), tab);

  // The address of another tab says nothing about this one, which is about to go: keep what is shown.
  const [filters, setFilters] = useHashState<DiscoveryFilters>(shown.current, (hash) =>
    parseDiscoveryHash(hash).tab === tab ? readDiscoveryFilters(hash, tab) : undefined);
  shown.current = filters;

  const change = useCallback((patch: DiscoveryFilters) => {
    const { pathname, search, hash } = window.location;
    replaceUrl(`${pathname}${search}#${writeDiscoveryFilters(hash, tab, patch)}`);
    setFilters((previous) => ({ ...previous, ...patch }));
  }, [setFilters, tab]);

  return [filters, change];
}
