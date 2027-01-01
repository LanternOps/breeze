import { useEffect, useRef } from 'react';
import { useRecentsStore } from '../../stores/recentsStore';
import { getPageItemPrefix, setPageItemPrefix, stripPageItemName } from '../../lib/pageItemName';

export { stripPageItemName };

const SEPARATOR = ' · ';

/**
 * For detail pages: once the item has loaded, show its name in the browser
 * tab ("Acme Dental · Organization | Breeze RMM") and in the command
 * palette's "Recently visited" list instead of the page's id-laden path.
 * Pass `undefined` while the item is loading.
 */
export function usePageItemName(name: string | null | undefined): void {
  const namePage = useRecentsStore((s) => s.namePage);
  const trimmed = name?.trim() ?? '';

  useEffect(() => {
    if (!trimmed) return;
    const prefix = `${trimmed}${SEPARATOR}`;
    const base = stripPageItemName(document.title);
    document.title = `${prefix}${base}`;
    setPageItemPrefix(prefix);
    namePage(`${window.location.pathname}${window.location.search}`, trimmed);
    return () => {
      if (getPageItemPrefix() === prefix) {
        setPageItemPrefix(null);
        if (document.title.startsWith(prefix)) document.title = document.title.slice(prefix.length);
      }
    };
  }, [trimmed, namePage]);
}

/**
 * For the page of a ticket, an alert or a site: whose the item is, once the page
 * has read it, so that "Recently viewed" can say so. Call it beside the name;
 * it asks for nothing. Pass `undefined` while the item is loading.
 */
export function usePageItemOrg(orgId: string | null | undefined): void {
  const setPageOrg = useRecentsStore((s) => s.setPageOrg);
  const ownPath = useRef<string | null>(null);

  useEffect(() => {
    const { pathname, search } = window.location;
    ownPath.current ??= pathname;
    // Back shows the address of the page it goes to while this one is still on screen.
    if (orgId && pathname === ownPath.current) setPageOrg(`${pathname}${search}`, orgId);
  }, [orgId, setPageOrg]);
}
