import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { ListHashState } from './useListHashState';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const ARRIVALS = ['popstate', 'hashchange'] as const;
const BY_HAND = ['click', 'keydown', 'input', 'change'] as const;

/**
 * True from the moment an address is there to be read (a load, a link, Back,
 * Forward) until the person does something on the page. In between, what changes
 * is the page reading that address, in as many renders as it takes.
 */
function useAddressArrived(): RefObject<boolean> {
  const arrived = useRef(true);
  useIsomorphicLayoutEffect(() => {
    const open = () => { arrived.current = true; };
    const close = () => { arrived.current = false; };
    // Capture: before the page's own listeners act on the same event.
    ARRIVALS.forEach((type) => window.addEventListener(type, open, true));
    BY_HAND.forEach((type) => window.addEventListener(type, close, true));
    return () => {
      ARRIVALS.forEach((type) => window.removeEventListener(type, open, true));
      BY_HAND.forEach((type) => window.removeEventListener(type, close, true));
    };
  }, []);
  return arrived;
}

/**
 * Another set of rows (`setKey`) starts at page 1, when a person chose it or
 * another organization in the header. When it came with an address, the page
 * number that the address names is of that set, and stays.
 *
 * True in the render that brings such a change: the address still names the old
 * page then, so the query asks for page 1 already and one request is sent.
 * `scope` is the organization in the header; null until it is known, as becoming
 * known is no change of it. `inAddress` false: no address names a page of this list.
 */
export function usePageOfSet(setKey: string, scope: string | null, update: (patch: Partial<Pick<ListHashState, 'page'>>) => void, inAddress = true): boolean {
  const arrived = useAddressArrived();
  const shown = useRef({ setKey, scope });
  const otherOrg = scope !== null && shown.current.scope !== null && shown.current.scope !== scope;
  const restarts = shown.current.setKey !== setKey && (otherOrg || !inAddress || !arrived.current);
  // A layout effect, so the request for the new set (a passive effect) never carries the old page.
  useIsomorphicLayoutEffect(() => {
    shown.current = { setKey, scope: scope ?? shown.current.scope };
    if (otherOrg) arrived.current = false;
    if (restarts) update({ page: 1 });
    // `otherOrg` and `restarts` follow from the others.
  }, [setKey, scope, update]);
  return restarts;
}
