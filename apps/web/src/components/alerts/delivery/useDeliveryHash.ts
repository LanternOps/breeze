import { useCallback, useRef, type MouseEvent } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';

/** The preview's own choice comes first (`#preview/high/cpu/all`); every other part of the page adds a `key=value`. */
export const DELIVERY_HASH_TABS = ['preview'] as const;
type DeliveryHashKey = 'channel' | 'rule' | 'escalation' | 'q' | 'type';

/** One value of the page's address, '' when it is not there. Writing replaces the entry, so Back leaves the page. */
export function useDeliveryHashKey(key: DeliveryHashKey): [string, (value: string) => void] {
  const [value, setValue] = useHashState<string>('', (hash) => parseHashGrammar(hash, DELIVERY_HASH_TABS).params[key]?.[0]);
  const write = useCallback((next: string) => {
    setValue(next);
    const hash = writeHashKeys(window.location.hash, { [key]: next ? [next] : null }, DELIVERY_HASH_TABS);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  }, [key, setValue]);
  return [value, write];
}

/** The record that the address names. Once found it stays while the address names it, so a new read never closes its form. */
export function useNamedRecord<T extends { id: string }>(id: string, find: (id: string) => T | undefined): T | null {
  const last = useRef<T | null>(null);
  const found = id ? find(id) : undefined;
  if (found) last.current = found;
  return id && last.current?.id === id ? last.current : null;
}

/** A link to a record on this same page: it opens the record and keeps the rest of the address. */
export function deliveryRecordLink(key: DeliveryHashKey, id: string) {
  return {
    href: writeHashKeys('', { [key]: [id] }, DELIVERY_HASH_TABS),
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // No step in the history: Back would close a form that somebody typed into, without asking.
      const hash = writeHashKeys(window.location.hash, { [key]: [id] }, DELIVERY_HASH_TABS);
      replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
  };
}
