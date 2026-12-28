import { useCallback } from 'react';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';
import { useHashState } from './useHashState';

export type HashParams = Readonly<Record<string, string[]>>;

/**
 * The `key=value` part of `#<tab>&<key>=<value>` (see `hashParams`). Null until the
 * address was read, so that a list asks once and with the filters it was opened with.
 * A change rewrites the address in place: choosing a filter is no step for Back.
 */
export function useHashParams(tabs: readonly string[]): [HashParams | null, (patch: Record<string, string | null>) => void] {
  const [params, setParams] = useHashState<HashParams | null>(null, (hash) => parseHashGrammar(hash, tabs).params);
  const write = useCallback((patch: Record<string, string | null>) => {
    const owned = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ? [value] : null]));
    const { pathname, search, hash } = window.location;
    replaceUrl(`${pathname}${search}${writeHashKeys(hash, owned, tabs)}`);
    setParams(parseHashGrammar(window.location.hash, tabs).params);
  }, [setParams, tabs]);
  return [params, write];
}
