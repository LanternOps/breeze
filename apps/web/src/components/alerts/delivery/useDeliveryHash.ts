import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';

/** The preview's own choice comes first (`#preview/high/cpu/all`); every other part of the page adds a `key=value`. */
export const DELIVERY_HASH_TABS = ['preview'] as const;
type DeliveryHashKey = 'channel' | 'rule' | 'escalation' | 'q' | 'type' | 'ruleq' | 'policyq';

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
function useNamedRecord<T extends { id: string }>(id: string, find: (id: string) => T | undefined): T | null {
  const last = useRef<T | null>(null);
  const found = id ? find(id) : undefined;
  if (found) last.current = found;
  return id && last.current?.id === id ? last.current : null;
}

/**
 * The form of one record, open while the address names that record. The address can move without the form
 * (Back, a link typed by hand): unsaved text then stays on screen and `left` asks for a question. `stay` puts
 * the address back; `close` drops the text. A name that `find` does not know is `missing`.
 */
export function useRecordForm<T extends { id: string }>(key: DeliveryHashKey, find: (id: string) => T | undefined) {
  const [named, write] = useDeliveryHashKey(key);
  const [unsavedId, setUnsavedId] = useState('');
  const record = useNamedRecord(unsavedId || named, find);
  const recordId = record?.id ?? '';
  const left = unsavedId !== '' && unsavedId !== named;
  const address = useRef('');
  useEffect(() => { if (!left) address.current = window.location.hash; });
  return {
    record,
    missing: named !== '' && record === null,
    left,
    open: write,
    setUnsaved: useCallback((unsaved: boolean) => setUnsavedId(unsaved ? recordId : ''), [recordId]),
    stay: () => goToHash(address.current),
    close: () => {
      setUnsavedId('');
      // The address already stands elsewhere, and what it names there may open.
      if (!left) write('');
    },
  };
}

/** Changes the address without a step in the history; every part of the page follows it. */
function goToHash(hash: string) {
  replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** A link to a record on this same page: it opens the record and keeps the rest of the address. */
export function deliveryRecordLink(key: DeliveryHashKey, id: string) {
  return {
    href: writeHashKeys('', { [key]: [id] }, DELIVERY_HASH_TABS),
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // No step in the history: Back would close a form that somebody typed into, without asking.
      goToHash(writeHashKeys(window.location.hash, { [key]: [id] }, DELIVERY_HASH_TABS));
    },
  };
}
