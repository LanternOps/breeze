import { useCallback, useRef, useSyncExternalStore } from 'react';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { pushUrl, replaceUrl, URL_CHANGE_EVENT } from './replaceUrl';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  window.addEventListener(URL_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener('hashchange', onChange);
    window.removeEventListener(URL_CHANGE_EVENT, onChange);
  };
}

const read = (key: string) => parseHashGrammar(window.location.hash, []).params[key]?.[0] ?? '';

/**
 * One choice of a list inside a record's tab (a filter, a search, a page), kept
 * in the address as `<key>=<value>` beside the open tab, so a reload and a
 * copied link show the same rows. '' is "not chosen" and leaves the address.
 *
 * The address is the only place it is held: it is right on the first render, so
 * the list is read once. It is written in place, without a history entry.
 * What it says is anyone's text: the caller checks it.
 */
export function useHashParam(key: string): [value: string, set: (next: string) => void] {
  const value = useSyncExternalStore(subscribe, () => read(key), () => '');
  // An answer that arrives after the person left must not write into the next page's address.
  const ownPath = useRef(typeof window === 'undefined' ? '' : window.location.pathname);
  const set = useCallback(
    (next: string) => {
      const { pathname, search, hash } = window.location;
      if (pathname !== ownPath.current || next === read(key)) return;
      replaceUrl(`${pathname}${search}${writeHashKeys(hash, { [key]: next ? [next] : null }, [])}`);
    },
    [key],
  );
  return [value, set];
}

/**
 * Sets several of these at once, as one change of the address ('' leaves it):
 * a list's filter together with the page that the other filter was on. A list
 * that went to page 1 by itself when its filter changes would also do so for an
 * address that is only read, by a reload or Back. Everything on the page that
 * follows the hash hears of it, the shared list included; `push` makes it a
 * step that Back takes back.
 */
export function setHashParams(changes: Readonly<Record<string, string>>, { push = false } = {}): void {
  const { pathname, search, hash } = window.location;
  const owned = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, value ? [value] : null]));
  const next = writeHashKeys(hash, owned, []);
  if (next === hash) return;
  (push ? pushUrl : replaceUrl)(`${pathname}${search}${next}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** A page number as the address names it; anything else is the first page. */
export function pageFromHash(value: string): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page > 1 ? page : 1;
}

/** The first page is not named. */
export const pageToHash = (page: number): string => (page > 1 ? String(page) : '');
