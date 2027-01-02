import { useCallback, useEffect, useRef } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { pushUrl, replaceUrl } from '@/lib/replaceUrl';
import { useHashParam } from '@/lib/useHashParam';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../shared/list';

const INSTANCE_KEY = 'instance';
/** The keys of the database list in the address; the instances have none of their own. */
export const DATABASE_HASH_PREFIX = 'db';
/** On the history entry that opening an instance added: which one it was. */
const OPENED_MARK = 'mssqlInstanceOpened';

const addressWith = (hash: string) => `${window.location.pathname}${window.location.search}${hash}`;

/**
 * The instance whose databases are open, in the address. Opening adds a history
 * entry, so Back closes the window; closing takes that entry back, so the list
 * stands as it was and the next Back leaves it. Behind a link that was opened
 * directly there is no list to go back to: its address is rewritten instead.
 */
export function useInstanceAddress(): { openId: string; open: (id: string) => void; close: () => void } {
  const [openId] = useHashParam(INSTANCE_KEY);
  // The step back arrives later than the press: a second press may not step again.
  // `hashchange`, for the page's history hook keeps `popstate` to itself.
  const steppingBack = useRef(false);
  useEffect(() => {
    const arrived = () => { steppingBack.current = false; };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, []);
  const open = useCallback((id: string) => {
    pushUrl(addressWith(writeHashKeys(window.location.hash, { [INSTANCE_KEY]: [id] }, [])), { [OPENED_MARK]: id });
  }, []);
  const close = useCallback(() => {
    if (steppingBack.current) return;
    const { hash } = window.location;
    const opened = (window.history.state as Record<string, unknown> | null)?.[OPENED_MARK];
    if (opened && opened === parseHashGrammar(hash, []).params[INSTANCE_KEY]?.[0]) {
      steppingBack.current = true;
      window.history.back();
      return;
    }
    // What the list of its databases kept in the address goes with it.
    const withoutList = writeListHash(hash, EMPTY_LIST_HASH_STATE, { hashPrefix: DATABASE_HASH_PREFIX });
    replaceUrl(addressWith(writeHashKeys(withoutList, { [INSTANCE_KEY]: null }, [])));
  }, []);
  return { openId, open, close };
}
