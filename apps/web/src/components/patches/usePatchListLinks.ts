import { useEffect, useLayoutEffect, useRef } from 'react';
import { URL_CHANGE_EVENT, replaceUrl } from '../../lib/replaceUrl';
import { adoptPatchListLink } from './patchesHash';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Rewrites an address that a link or Back brought to the form the page keeps
 * (`adoptPatchListLink`). Call it before every hook that reads the hash.
 */
export function usePatchListLinks(): void {
  const before = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    const adopt = () => {
      const hash = window.location.hash;
      const next = adoptPatchListLink(hash, before.current);
      before.current = next;
      if (next !== hash) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    };
    const written = () => { before.current = window.location.hash; };
    adopt();
    // In the capture phase: before the page and its lists read the hash.
    window.addEventListener('hashchange', adopt, true);
    window.addEventListener(URL_CHANGE_EVENT, written);
    return () => {
      window.removeEventListener('hashchange', adopt, true);
      window.removeEventListener(URL_CHANGE_EVENT, written);
    };
  }, []);
}
