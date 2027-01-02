import { useEffect, useState } from 'react';

/**
 * Whether a menu is open anywhere on the page. Looked up only while `watch` is set. A class that asks the
 * body with `:has()` would say the same, but the browser then styles the whole page again at every change.
 */
export function useMenuIsOpen(watch: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!watch) return;
    const look = () => setOpen(document.querySelector('[role="menu"]') !== null);
    look();
    const changed = new MutationObserver(look);
    // Not the body: a page change puts a new one in place, and the messages stay.
    changed.observe(document.documentElement, { childList: true, subtree: true });
    return () => { changed.disconnect(); setOpen(false); };
  }, [watch]);
  return open;
}
