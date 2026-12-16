// The old Devices list stays reachable for one release after the new list
// became the default (#13852 W3a4): `#list=classic`, offered from the page's
// overflow menu. W3b removes the old list, this module and the key.
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { URL_CHANGE_EVENT, replaceUrl } from '../../../lib/replaceUrl';
import { mirrorLegacyDeviceHash } from './legacyHash';

const LIST_KEY = 'list';
const CLASSIC = 'classic';

/** Keys only the new list reads (C8). The old list keeps its own: `filtersV2`, `deviceClass`, `sort`, `orgId`. */
const NEW_LIST_ONLY_KEYS = ['filters', 'class', 'group', 'q', 'page', 'size'] as const;

export function isClassicListHash(hash: string): boolean {
  return parseHashGrammar(hash, [])?.params[LIST_KEY]?.[0] === CLASSIC;
}

/** The hash that shows the old list: the new list's filter and class in the old keys, and `list=classic`. */
export function hashForClassicList(hash: string): string {
  const mirrored = mirrorLegacyDeviceHash(hash) ?? hash;
  return writeHashKeys(mirrored, { [LIST_KEY]: [CLASSIC] }, []);
}

/**
 * The hash that shows the new list: no `list=classic`, and none of the new
 * list's own keys, so the new list adopts what the old list last wrote.
 */
export function hashForNewList(hash: string): string {
  const owned: Record<string, null> = { [LIST_KEY]: null };
  for (const key of NEW_LIST_ONLY_KEYS) owned[key] = null;
  return writeHashKeys(hash, owned, []);
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function rewriteHash(next: string) {
  replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
}

/**
 * Which list the Devices page shows. `null` until the URL is read (the server
 * render knows no hash). A hash that gains `list=classic` (a followed link)
 * switches to the old list; a hash that loses it does not switch back, because
 * the page's own dialogs clear the hash. Only `showNew` returns to the new list.
 */
export function useClassicDeviceList(): {
  classic: boolean | null;
  showClassic: () => void;
  showNew: () => void;
} {
  const [classic, setClassic] = useState<boolean | null>(null);

  useIsomorphicLayoutEffect(() => {
    setClassic(isClassicListHash(window.location.hash));
    const onChange = () => {
      if (isClassicListHash(window.location.hash)) setClassic(true);
    };
    window.addEventListener('hashchange', onChange);
    window.addEventListener(URL_CHANGE_EVENT, onChange);
    return () => {
      window.removeEventListener('hashchange', onChange);
      window.removeEventListener(URL_CHANGE_EVENT, onChange);
    };
  }, []);

  const showClassic = useCallback(() => {
    rewriteHash(hashForClassicList(window.location.hash));
    setClassic(true);
  }, []);
  const showNew = useCallback(() => {
    rewriteHash(hashForNewList(window.location.hash));
    setClassic(false);
  }, []);

  return { classic, showClassic, showNew };
}
