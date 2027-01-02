import { useEffect, useRef } from 'react';
import { URL_CHANGE_EVENT } from '../../../lib/replaceUrl';
import { parseListHash, type ListHashOptions } from './useListHashState';

/** Which rows the list's hash asks for: a sort, a page or a page size is not part of it. */
function setKey(opts?: ListHashOptions): string {
  const { filter, unreadableFilter, search, cls, groupIds } = parseListHash(window.location.hash, opts);
  return JSON.stringify([filter, unreadableFilter ?? null, search, cls, groupIds]);
}

/**
 * Calls back when the list's filter, search, class or groups change, whoever
 * changed them. For what a page still holds of a selection the list has already
 * dropped: an answer on its way, or a confirmation waiting for the user.
 */
export function useListSetChange(onChange: () => void, opts?: ListHashOptions): void {
  const latest = useRef({ onChange, opts });
  latest.current = { onChange, opts };
  useEffect(() => {
    let shown = setKey(latest.current.opts);
    const check = () => {
      const next = setKey(latest.current.opts);
      if (next === shown) return;
      shown = next;
      latest.current.onChange();
    };
    window.addEventListener(URL_CHANGE_EVENT, check);
    window.addEventListener('hashchange', check);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, check);
      window.removeEventListener('hashchange', check);
    };
  }, []);
}
