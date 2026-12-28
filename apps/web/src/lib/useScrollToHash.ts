import { useEffect } from 'react';
import { scrollWithinNearest } from './scrollWithin';

/**
 * Brings the section that the URL hash names into view, on a page that draws
 * its sections only after loading. The browser looks for the element once,
 * while the page still says "Loading", and does not try again.
 *
 * Scrolls when `ready` turns true and on every `hashchange` after it. Only the
 * ids in `anchors` count, so a hash that carries something else is left alone;
 * the hash is read, never written. A link to a section from a component that
 * can stand on the same page needs `claimSamePageHashClick` for the
 * `hashchange`.
 *
 * @param anchors Element ids. Pass a constant, not an array made in render.
 */
export function useScrollToHash(anchors: readonly string[], ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const scroll = () => {
      const id = window.location.hash.slice(1);
      const target = anchors.includes(id) ? document.getElementById(id) : null;
      if (target) scrollWithinNearest(target, { block: 'start' });
    };
    scroll();
    window.addEventListener('hashchange', scroll);
    return () => window.removeEventListener('hashchange', scroll);
  }, [anchors, ready]);
}
