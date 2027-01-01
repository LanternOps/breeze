import { useEffect, useRef, type RefObject } from 'react';
import { useRecentsStore } from '../../stores/recentsStore';
import { getPageItemPrefix, setPageItemPrefix, stripPageItemName } from '../../lib/pageItemName';

export { stripPageItemName };

const SEPARATOR = ' · ';

/**
 * True once Back or Forward has changed the address while this page is still on
 * screen: what it reads from then on is not about the address in the browser.
 * An address that the page gives itself stays its own.
 */
function useAddressLeft(): RefObject<boolean> {
  const left = useRef(false);
  const own = useRef<string | null>(null);
  useEffect(() => {
    if (!left.current) own.current = window.location.pathname;
  });
  useEffect(() => {
    const onPopState = () => { left.current = window.location.pathname !== own.current; };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return left;
}

/** Puts the name of the item in front of the title of the browser tab. */
function usePageItemTitle(name: string): void {
  useEffect(() => {
    if (!name) return;
    const prefix = `${name}${SEPARATOR}`;
    const base = stripPageItemName(document.title);
    document.title = `${prefix}${base}`;
    setPageItemPrefix(prefix);
    return () => {
      if (getPageItemPrefix() === prefix) {
        setPageItemPrefix(null);
        if (document.title.startsWith(prefix)) document.title = document.title.slice(prefix.length);
      }
    };
  }, [name]);
}

/**
 * For the page of an alert or a site, whose frame (`RecordPage`) reports the name
 * alone: remembers its name and its organization together, so that "Recently
 * viewed" can say whose it is. It asks for nothing. Pass `undefined` while the
 * item is loading.
 */
export function usePageItem(name: string | null | undefined, orgId?: string | null): void {
  const namePage = useRecentsStore((s) => s.namePage);
  const addressLeft = useAddressLeft();
  const trimmed = name?.trim() ?? '';

  useEffect(() => {
    if (trimmed && !addressLeft.current) namePage(`${window.location.pathname}${window.location.search}`, trimmed, orgId);
  }, [trimmed, orgId, namePage, addressLeft]);
}

/**
 * For detail pages: once the item has loaded, show its name in the browser
 * tab ("Acme Dental · Organization | Breeze RMM") and in the command
 * palette's "Recently visited" list instead of the page's id-laden path.
 * Pass `undefined` while the item is loading.
 */
export function usePageItemName(name: string | null | undefined): void {
  usePageItemTitle(name?.trim() ?? '');
  usePageItem(name);
}

/**
 * For a record that is also opened in place, at the address of its list: names the
 * browser tab, and remembers the record under its own address, whatever the
 * browser shows. `null` while it is loading or when it is not what the page is about.
 */
export function useOpenedRecord(record: { path: string; title: string; name: string; orgId: string } | null): void {
  const userId = useRecentsStore((s) => s.userId);
  const recordPage = useRecentsStore((s) => s.recordPage);
  const namePage = useRecentsStore((s) => s.namePage);
  const addressLeft = useAddressLeft();
  const visited = useRef<string | null>(null);
  const { path = '', title = '', orgId } = record ?? {};
  const name = record?.name.trim() ?? '';
  usePageItemTitle(name);

  useEffect(() => {
    if (!userId || !path || !name || addressLeft.current) return;
    // A new name or organization of the record on screen is no further visit.
    if (visited.current === path) return namePage(path, name, orgId);
    visited.current = path;
    const { pathname, search } = window.location;
    // The same record by another address, such as its number: once is enough.
    const alias = pathname.startsWith(path.slice(0, path.lastIndexOf('/') + 1)) ? `${pathname}${search}` : undefined;
    recordPage({ path, title, name, orgId, insteadOf: alias });
  }, [userId, path, title, name, orgId, recordPage, namePage, addressLeft]);
}
