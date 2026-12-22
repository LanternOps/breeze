import { useEffect, useRef } from 'react';
import { seedRouterHistoryState, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { claimSamePageHistory } from '@/lib/samePageHistory';

const address = (): string => window.location.pathname + window.location.search;

/**
 * Back and Forward on a record.
 *
 * Between two entries of the open record they stay on the page. The router would
 * fetch and swap it when it was opened without a hash, and the record would be
 * read again. `hashchange` still follows, so the tab is read from the hash as ever.
 *
 * To and from another page they are the router's, which skips an entry without a
 * state: the address would then name this record under the other page. A plain
 * `location.hash` write makes such an entry, so it gets its state here, whoever wrote it.
 *
 * `RecordHeader` and `useRecordHash` both call it: a page may use one without the other.
 */
export function useRecordHistory(): void {
  const page = useRef<string | null>(null);
  // Each render, too: a page may rewrite its own address without an event.
  useEffect(() => {
    page.current = address();
  });

  useEffect(() => {
    const addressChanged = () => {
      page.current = address();
    };
    // The router's load of the next page. Back meanwhile has to reach it, to stop that.
    let leaving: AbortSignal | undefined;
    const beforeLeaving = (event: Event) => {
      seedRouterHistoryState();
      leaving = (event as Event & { signal?: AbortSignal }).signal;
    };
    const release = claimSamePageHistory(({ state }) => {
      if (!state || address() !== page.current || (leaving && !leaving.aborted)) return false;
      // What the router does for a step within a page.
      const { scrollX, scrollY } = state as { scrollX?: number; scrollY?: number };
      if (scrollX !== undefined && scrollY !== undefined) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
      // The sidebar mirrors the address; its own popstate listener is skipped.
      window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
      return true;
    });
    seedRouterHistoryState();
    window.addEventListener('hashchange', seedRouterHistoryState);
    window.addEventListener(URL_CHANGE_EVENT, addressChanged);
    document.addEventListener('astro:before-preparation', beforeLeaving);
    return () => {
      release();
      window.removeEventListener('hashchange', seedRouterHistoryState);
      window.removeEventListener(URL_CHANGE_EVENT, addressChanged);
      document.removeEventListener('astro:before-preparation', beforeLeaving);
    };
  }, []);
}
