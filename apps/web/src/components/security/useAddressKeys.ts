import { useCallback } from 'react';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { replaceUrl } from '../../lib/replaceUrl';
import { useHashState } from '../../lib/useHashState';

export type AddressKeys<K extends string> = Record<K, string>;

/** `/page#key=value`; an empty value names no choice, so the link takes that filter off. */
export function addressWithKeys(path: string, values: Partial<Record<string, string>>): string {
  return `${path}#${Object.entries(values).map(([key, value]) => `${key}=${encodeURIComponent(value ?? '')}`).join('&')}`;
}

/**
 * A page's filters, search and page as `key=value` in the address: a reload, a
 * copied link and Back open the page as it was. '' is "not set". A change
 * replaces the address, so it adds no entry to the history. `keys` must be stable.
 */
export function useAddressKeys<K extends string>(keys: readonly K[]): [AddressKeys<K>, (patch: Partial<AddressKeys<K>>) => void] {
  const none = Object.fromEntries(keys.map((key) => [key, ''])) as AddressKeys<K>;
  const read = (hash: string): AddressKeys<K> => {
    const { params } = parseHashGrammar(hash, []);
    return Object.fromEntries(keys.map((key) => [key, params[key]?.join(',') ?? ''])) as AddressKeys<K>;
  };
  const [values, setValues] = useHashState<AddressKeys<K>>(none, read);
  const update = useCallback((patch: Partial<AddressKeys<K>>) => {
    setValues((prev) => ({ ...prev, ...patch }));
    const owned = Object.fromEntries(Object.entries<string | undefined>(patch).map(([key, value]) => [key, value ? [value] : null]));
    replaceUrl(`${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, owned, [])}`);
  }, [setValues]);
  return [values, update];
}

/** A page number from the address; anything else is page 1. */
export const pageFrom = (value: string): number => (/^[1-9]\d{0,6}$/.test(value) ? Number(value) : 1);
