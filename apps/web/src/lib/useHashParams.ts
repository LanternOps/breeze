import { useCallback } from 'react';
import { parseHashGrammar, writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';
import { useHashState } from './useHashState';

export type HashParams = Readonly<Record<string, string[]>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The server refuses a value that it does not know, and asking again cannot help:
// what an address holds beyond the known values counts as not there.
/** The value of `key` when it is one of `allowed`. */
export const readChoice = <T extends string>(params: HashParams | null, key: string, allowed: readonly T[]): T | undefined =>
  allowed.find((entry) => entry === params?.[key]?.[0]);
/** The value of `key` when it has the form of an id. */
export const readId = (params: HashParams | null, key: string): string | undefined =>
  params?.[key]?.[0] && UUID.test(params[key][0]) ? params[key][0] : undefined;
/** The text of `key`, unless it is longer than the server takes. */
export const readText = (params: HashParams | null, key: string, max: number): string | undefined =>
  (params?.[key]?.[0]?.length ?? 0) > max ? undefined : params?.[key]?.[0];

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
