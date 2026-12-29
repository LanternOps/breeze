import { useEffect, useLayoutEffect } from 'react';
import { URL_CHANGE_EVENT, replaceUrl } from '../../lib/replaceUrl';
import { adoptScansLink } from './scansHash';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// One listener for as long as the module lives, idle while no page is mounted.
// In the capture phase, and there before the list on the page listens: the
// address is complete when they read it.
let onHashChange: (() => void) | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => onHashChange?.(), true);
}

/**
 * Completes an address that a link brought to the open IOC scans page with the
 * filter of the threat list it was followed from (`adoptScansLink`). Call it
 * before every hook that reads the hash. An address of another page, on Back
 * while this one is still mounted, is neither read nor written.
 */
export function useThreatsTabLinks(): void {
  useIsomorphicLayoutEffect(() => {
    const page = window.location.pathname;
    let before = window.location.hash;
    const adopt = () => {
      if (window.location.pathname !== page) return;
      const { hash, search } = window.location;
      const next = adoptScansLink(hash, before);
      before = next;
      if (next !== hash) replaceUrl(`${page}${search}${next}`);
    };
    const written = () => { if (window.location.pathname === page) before = window.location.hash; };
    onHashChange = adopt;
    window.addEventListener(URL_CHANGE_EVENT, written);
    return () => {
      if (onHashChange === adopt) onHashChange = null;
      window.removeEventListener(URL_CHANGE_EVENT, written);
    };
  }, []);
}
