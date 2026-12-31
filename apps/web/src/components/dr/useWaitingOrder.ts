import { useEffect, useLayoutEffect, useRef } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { EXECUTIONS_HASH_PREFIX, parseAddress, TABS, type DrAddress } from './useDrAddress';

const ORDER_KEY = `${EXECUTIONS_HASH_PREFIX}.sort`;
const ORDER = /^(type|plan|status|duration|started)\.(asc|desc)$/;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function readOrder(hash: string): string | null {
  const order = parseHashGrammar(hash, TABS).params[ORDER_KEY]?.[0];
  return order && ORDER.test(order) ? order : null;
}

/**
 * The order asked for of the executions, while they are there only in part. The
 * list has no order then and takes it out of the address, so that the two say the
 * same. It is kept here, and goes back into the address once everything is read.
 * Null when none waits.
 */
export function useWaitingOrder(address: DrAddress | null, inPart: boolean): string | null {
  const latest = useRef<{ address: DrAddress | null; inPart: boolean; order: string | null }>({ address: null, inPart, order: null });
  const [order, setOrder] = useHashState<string | null>(null, (hash) => {
    const next = parseAddress(hash);
    const named = next.tab === 'executions' ? readOrder(hash) : null;
    const { address: shown, inPart: waits, order: waiting } = latest.current;
    if (named || !waits) return named;
    // The same list, such as behind an execution that was opened: its order still waits.
    const sameList = next.tab === 'executions' && shown?.tab === 'executions'
      && next.planId === shown.planId && next.status === shown.status;
    return sameList ? waiting : null;
  });
  latest.current = { address, inPart, order };

  // Back shows the address of the next page while this one is still there.
  const ownPath = useRef(typeof window === 'undefined' ? '' : window.location.pathname);

  // Layout effects: this one stops following the address before the list, in
  // the same commit, takes the order out of it.
  useIsomorphicLayoutEffect(() => {
    if (inPart) return undefined;
    const waiting = latest.current.order;
    const { pathname, search, hash } = window.location;
    if (waiting && pathname === ownPath.current && !readOrder(hash) && parseAddress(hash).tab === 'executions') {
      replaceUrl(`${pathname}${search}${writeHashKeys(hash, { [ORDER_KEY]: [waiting] }, TABS)}`);
      // The list reads its state from the address when that changes.
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
    const follow = () => setOrder(readOrder(window.location.hash));
    window.addEventListener(URL_CHANGE_EVENT, follow);
    return () => window.removeEventListener(URL_CHANGE_EVENT, follow);
  }, [inPart, setOrder]);

  return inPart ? order : null;
}
