/**
 * Take Back / Forward between two of this page's own history entries before
 * Astro's router does. The router would treat the step as a navigation and,
 * unless the location it last moved to carries a hash, re-fetch and swap the
 * page (remounting every island). Why this cannot be an ordinary listener, and
 * how the hook gets ahead of the router: `public/same-page-history.js`.
 *
 * `claim` runs on every popstate. Return true once it has handled the step
 * (the router and every later listener then never see it); return false to
 * leave it alone. Returns an unregister function. With `first` it runs before
 * the claims made without it.
 *
 * Without the hook (a layout that does not load it) the claim still runs, as
 * an ordinary listener behind the router.
 */
export type SamePageHistoryClaim = (event: PopStateEvent) => boolean;
export type HashChangeClaim = (event: HashChangeEvent) => boolean;

type HookWindow = typeof window & {
  __breezeSamePageHistory?: {
    claim: (fn: SamePageHistoryClaim, options?: { first?: boolean }) => () => void;
    /** Missing while the browser still holds the script of an older version. */
    claimHash?: (fn: HashChangeClaim) => () => void;
  };
};

export function claimSamePageHistory(claim: SamePageHistoryClaim, options?: { first?: boolean }): () => void {
  if (typeof window === 'undefined') return () => {};
  const hook = (window as HookWindow).__breezeSamePageHistory;
  if (hook) return hook.claim(claim, options);
  const listener = (event: PopStateEvent) => { claim(event); };
  window.addEventListener('popstate', listener);
  return () => window.removeEventListener('popstate', listener);
}

/**
 * Hear of a new hash before every listener of the page. Return true to keep the
 * change from them. An ordinary listener cannot do that: Chromium calls the
 * listeners on `window` in the order they were added, capture or not. Without
 * the hook the claim runs as a capture listener.
 */
export function claimHashChange(claim: HashChangeClaim): () => void {
  if (typeof window === 'undefined') return () => {};
  const claimHash = (window as HookWindow).__breezeSamePageHistory?.claimHash;
  if (claimHash) return claimHash(claim);
  const listener = (event: HashChangeEvent) => {
    if (claim(event)) event.stopImmediatePropagation();
  };
  window.addEventListener('hashchange', listener, true);
  return () => window.removeEventListener('hashchange', listener, true);
}
