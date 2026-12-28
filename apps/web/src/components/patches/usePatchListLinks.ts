import { useEffect, useLayoutEffect } from 'react';
import { URL_CHANGE_EVENT, replaceUrl } from '../../lib/replaceUrl';
import { adoptPatchListLink } from './patchesHash';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// One listener for as long as the module lives, idle while no page is mounted:
// a tab's own list can be mounted, and listen, before the page's effects run
// (the Compliance tab after a reload), and this one has to come first.
let onHashChange: (() => void) | null = null;
if (typeof window !== 'undefined') {
  // In the capture phase: before the page and its lists read the hash.
  window.addEventListener('hashchange', () => onHashChange?.(), true);
}

/**
 * Rewrites an address that a link or Back brought to the form the page keeps
 * (`adoptPatchListLink`). Call it before every hook that reads the hash.
 * On Back or Forward to another page this one is still mounted when the address
 * changes: that address is the other page's, and is neither read nor written.
 */
export function usePatchListLinks(): void {
  useIsomorphicLayoutEffect(() => {
    let before: string | null = null;
    const page = window.location.pathname;
    const adopt = () => {
      if (window.location.pathname !== page) return;
      const hash = window.location.hash;
      const next = adoptPatchListLink(hash, before);
      before = next;
      if (next !== hash) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    };
    const written = () => { if (window.location.pathname === page) before = window.location.hash; };
    adopt();
    onHashChange = adopt;
    window.addEventListener(URL_CHANGE_EVENT, written);
    return () => {
      if (onHashChange === adopt) onHashChange = null;
      window.removeEventListener(URL_CHANGE_EVENT, written);
    };
  }, []);
}
