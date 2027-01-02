import { useEffect } from 'react';
import { seedRouterHistoryState, URL_CHANGE_EVENT } from './replaceUrl';
import { claimSamePageHistory } from './samePageHistory';

const address = (): string => window.location.pathname + window.location.search;

// Shared by whichever parts are mounted: a header may mount in the middle of a step.

/** The address of the page on screen. */
let page: string | undefined;
/**
 * Back or Forward went to the address of another page, and this one is still on screen: the
 * router is loading that page, or ignored an entry without a state. The address is not ours then.
 */
let away = false;
const learnAddress = (): void => {
  if (!away) page = address();
};

/** The router's load of the next page. Back meanwhile has to reach the router, to stop it. */
let navigation: Event | undefined;
const isLeaving = (): boolean =>
  navigation !== undefined && !navigation.defaultPrevented && !(navigation as Event & { signal?: AbortSignal }).signal?.aborted;
if (typeof document !== 'undefined') {
  document.addEventListener('astro:before-preparation', (event) => {
    navigation = event;
  });
  document.addEventListener('astro:after-swap', () => {
    navigation = undefined;
    away = false;
    learnAddress();
  });
}

/**
 * Back and Forward on a page that keeps its tab (or any other state) in the hash.
 * A page with a tab strip calls it once; the strip goes on writing `location.hash`.
 *
 * Between two entries of the open page they stay on it. The router would fetch and
 * swap the page when it was opened without a hash, and everything on it would be
 * read again. `hashchange` still follows, so the tab is read from the hash as ever.
 *
 * To and from another page they are the router's, which skips an entry without a
 * state: the address would then name this page under the content of the other one.
 * A plain `location.hash` write makes such an entry, so it gets its state here,
 * whoever wrote it.
 *
 * It may be called more than once on a page (`RecordHeader` and `useRecordHash` both do).
 */
export function usePageHistory(): void {
  // Each render, too: a page may rewrite its own address without an event.
  useEffect(learnAddress);

  useEffect(() => {
    const release = claimSamePageHistory(({ state }) => {
      away = address() !== page;
      if (!state || away || isLeaving()) return false;
      // What the router does for a step within a page.
      const { scrollX, scrollY } = state as { scrollX?: number; scrollY?: number };
      if (scrollX !== undefined && scrollY !== undefined) window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
      // The sidebar mirrors the address; its own popstate listener is skipped.
      window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
      return true;
    });
    seedRouterHistoryState();
    window.addEventListener('hashchange', seedRouterHistoryState);
    window.addEventListener(URL_CHANGE_EVENT, learnAddress);
    document.addEventListener('astro:before-preparation', seedRouterHistoryState);
    return () => {
      release();
      window.removeEventListener('hashchange', seedRouterHistoryState);
      window.removeEventListener(URL_CHANGE_EVENT, learnAddress);
      document.removeEventListener('astro:before-preparation', seedRouterHistoryState);
    };
  }, []);
}
