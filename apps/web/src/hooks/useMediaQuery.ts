import { useEffect, useLayoutEffect, useState } from 'react';
import { useHydrated } from './useHydrated';

// On the client the real value is adopted before the next paint, so hydration
// itself never draws the wide layout in a narrow window.
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function read(query: string, fallback: boolean): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : fallback;
}

/**
 * Live `window.matchMedia(query).matches`, following the query's `change`
 * events. `fallback` is what the server renders, and what environments without
 * matchMedia keep (e.g. jsdom).
 *
 * The first render in the browser depends on where the component comes from:
 * - Hydrating server HTML, it is `fallback` again, and the real value follows
 *   before the next paint. React does not patch attributes that differ while
 *   hydrating, so reading the window at once would leave the server's class on
 *   the element for good (the phone tab strip stayed `invisible`). Effects of
 *   that first render do run once with `fallback`: one that acts on the width
 *   must be able to correct itself when the real value comes.
 * - Mounting later (behind a loading state, in a dialog), there is no server
 *   HTML to agree with, so it is the real value at once: no child mounts and no
 *   effect runs for a width the window does not have.
 */
export function useMediaQuery(query: string, fallback = false): boolean {
  const hydrated = useHydrated();
  const [matches, setMatches] = useState(() => (hydrated ? read(query, fallback) : fallback));

  useIsomorphicLayoutEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const apply = () => setMatches(mq.matches);
    apply();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
    // Safari < 14 only has the deprecated listener API.
    mq.addListener?.(apply);
    return () => mq.removeListener?.(apply);
  }, [query]);

  return matches;
}
