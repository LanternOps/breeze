import { useEffect, useRef } from 'react';
import { useHashState } from '@/lib/useHashState';
import { threatsHrefFromOld } from './threats/oldThreatLinks';

/** `settling` until the address is read, as on the server; `moving` once the browser opens the threat list. */
export type PagePlace = 'settling' | 'here' | 'moving';

/**
 * Moves an old address of this page that showed threats (`oldThreatLinks.ts`)
 * to the threat list, when the page opens and when such a link is followed on
 * it. The old address is replaced, so Back does not lead to it again. Draw and
 * read nothing of the page's content unless the answer is `here`. Call it
 * before the other hooks that read the hash.
 */
export function useMoveToThreats(path: '/security/scans' | '/incidents'): PagePlace {
  const mountedAt = useRef<string | null>(null);
  const now = useRef<PagePlace>('settling');
  const sentTo = useRef<string | null>(null);
  const read = (): PagePlace => {
    mountedAt.current ??= window.location.pathname;
    // On Back the address is already another page's while this one is still there.
    if (window.location.pathname !== mountedAt.current) return now.current;
    const target = threatsHrefFromOld(path, window.location.hash);
    if (target !== null && target !== sentTo.current) window.location.replace(target);
    sentTo.current = target;
    now.current = target === null ? 'here' : 'moving';
    return now.current;
  };
  const [place] = useHashState<PagePlace>('settling', read);

  useEffect(() => {
    // The browser can bring the page back as it was when it moved on. Its
    // address is another one then, for every part that reads the hash.
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) window.dispatchEvent(new HashChangeEvent('hashchange')); };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  return place;
}
