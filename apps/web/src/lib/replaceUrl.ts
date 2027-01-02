/**
 * History helpers that never wipe the state object Astro's view-transition
 * router keeps in `history.state` ({ index, scrollX, scrollY }).
 *
 * `history.replaceState(null | {}, …)` discards that object; the router's next
 * navigation then reads `history.state.index` from null and throws
 * "Cannot read properties of null (reading 'index')" (#8331). Always use
 * `replaceUrl` to rewrite the URL in place. Enforced by
 * `lib/__tests__/no-wipe-history-state.test.ts`.
 */

/**
 * `history.replaceState` fires neither `hashchange` nor `popstate`, so anything
 * that mirrors the URL outside the component that wrote it (the sidebar's
 * active-entry highlight) would go stale. `replaceUrl` therefore announces
 * every in-place rewrite with this event on `window`.
 */
export const URL_CHANGE_EVENT = 'breeze:urlchange';

/** Rewrite the current URL in place (no new entry), preserving `history.state`. */
export function replaceUrl(url: string): void {
  if (typeof window === 'undefined') return;
  window.history.replaceState(window.history.state, '', url);
  window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
}

/**
 * Add a history entry for `url` (Back returns to the current URL), carrying
 * `history.state` over so the router's index and scroll fields survive on the
 * new entry. `marks` are added beside them: they travel with the entry through
 * Back / Forward, a remount or a reload (the router and `replaceUrl` keep
 * unknown fields). Like `replaceUrl` it fires neither `hashchange` nor
 * `popstate`, so it announces the move with URL_CHANGE_EVENT.
 */
export function pushUrl(url: string, marks?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  const state = marks ? { ...(window.history.state ?? {}), ...marks } : window.history.state;
  window.history.pushState(state, '', url);
  window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
}

/**
 * A plain `window.location.hash = x` assignment pushes an entry whose
 * `history.state` is null, which the router cannot cope with on its next
 * `navigate(..., { history: 'replace' })`. Seed the router's expected shape
 * when the state is missing; existing state is left untouched.
 *
 * `index: 0` is a placeholder: the router's own counter is module-private, so
 * the seeded entry may later report the wrong back/forward direction to the
 * transition animation. That is cosmetic; the alternative is the throw.
 */
export function seedRouterHistoryState(): void {
  if (typeof window === 'undefined') return;
  if (window.history.state !== null && window.history.state !== undefined) return;
  window.history.replaceState({ index: 0, scrollX: window.scrollX, scrollY: window.scrollY }, '');
}

/** Adds `marks` to the current entry's `history.state`, beside the router's fields. The URL stays, so nothing is announced. */
export function markHistoryEntry(marks: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  seedRouterHistoryState();
  window.history.replaceState({ ...window.history.state, ...marks }, '');
}
