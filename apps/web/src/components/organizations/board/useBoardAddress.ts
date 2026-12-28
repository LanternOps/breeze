import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { writeHashKeys } from '@/lib/hashParams';
import { replaceUrl, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { parseListHash, type ListHashState } from '../../shared/list/useListHashState';
import { readOldBoardHash } from './boardFilterQuery';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const DEFAULT_PAGE_SIZE = 50;

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  window.addEventListener(URL_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener('hashchange', onChange);
    window.removeEventListener(URL_CHANGE_EVENT, onChange);
  };
}

const replaceHash = (hash: string) => replaceUrl(window.location.pathname + window.location.search + hash);

export interface BoardAddress {
  /** What the list's address asks for, for what the page draws beside the list. */
  query: ListHashState;
  /** False until an address from before has been put in today's form: the list reads it only then. */
  ready: boolean;
  /** An organization the address named (`#<uuid>`), to be shown once. */
  named: string | null;
  setNamed(organizationId: string | null): void;
  /**
   * Shows the page on which the organization at `index` of the partner's own order is, with nothing filtered.
   * Where the list cannot be in that order, `name` finds it instead.
   */
  showPageOf(index: number, total: number, name?: string): void;
}

export function useBoardAddress(): BoardAddress {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash, () => '');
  const query = useMemo(() => parseListHash(hash), [hash]);
  const [ready, setReady] = useState(false);
  const [named, setNamed] = useState<string | null>(null);

  useIsomorphicLayoutEffect(() => {
    const ownPath = window.location.pathname;
    const translate = () => {
      // Back shows the address of the next page while this one is still on screen.
      if (window.location.pathname !== ownPath) return;
      const old = readOldBoardHash(window.location.hash);
      if (!old) return;
      if (old.organizationId) setNamed(old.organizationId);
      replaceHash(old.hash);
    };
    translate();
    setReady(true);
    // Capture: before the list reads the same event.
    window.addEventListener('hashchange', translate, true);
    return () => window.removeEventListener('hashchange', translate, true);
  }, []);

  const showPageOf = useCallback((index: number, total: number, name?: string) => {
    const { pageSize, sort } = parseListHash(window.location.hash);
    const size = pageSize ?? DEFAULT_PAGE_SIZE;
    // On a single page it is there in any order; else only the partner's own order says where.
    const reorder = total > size && sort !== null && !(sort.key === 'order' && sort.dir === 'asc');
    const byName = reorder && name !== undefined;
    const page = total > size && !byName ? Math.floor(index / size) + 1 : 1;
    replaceHash(writeHashKeys(window.location.hash, {
      filters: null, q: byName ? [name] : null, page: page > 1 ? [String(page)] : null, ...(reorder && !byName ? { sort: ['order.asc'] } : {}),
    }, []));
    // The list reads its address on this event only.
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }, []);

  return { query, ready, named, setNamed, showPageOf };
}
