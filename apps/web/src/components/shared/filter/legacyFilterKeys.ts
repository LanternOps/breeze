// A list that kept its filter in keys of its own before `filters=` still opens
// its old links: the page gives a map from each old key to the condition it
// meant, and the hash is rewritten in place to the one form.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { encodeListFilter } from '../list/listFilterCodec';

/**
 * What one old key meant. `values` are its decoded values; a bare key
 * (`#hideNoise`) has none. Returns a condition, a whole group of them
 * (`#view=mine`), or the search text it carried; `undefined` when the value
 * narrows nothing (`noise=0`); or `null` when the value is not one the key
 * knows: the list then holds, as for any filter it cannot read.
 */
export type LegacyFilterKey = (values: string[]) => FilterCondition | FilterConditionGroup | { search: string } | null | undefined;
/** Old key, as written in the hash (never prefixed), to its meaning. */
export type LegacyFilterKeys = Readonly<Record<string, LegacyFilterKey>>;

export interface LegacyFilterOptions {
  hashPrefix?: string;
  knownTabs?: readonly string[];
  legacyKeys?: LegacyFilterKeys;
}

/** Marks a `filters` value that carries old keys it could not translate. `:` is not base64url, so it never decodes. */
const UNTRANSLATED = 'old:';

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * The hash with the old keys turned into one `filters` value and one `q`, every
 * other segment kept. What several keys meant is joined with AND. `filters` in
 * the same link wins over the old filter keys, and `q` over an old search.
 * Returns the hash unchanged when it names no old key.
 */
export function translateLegacyFilterKeys(hash: string, opts?: LegacyFilterOptions): string {
  const keys = opts?.legacyKeys;
  if (!keys) return hash;
  const isOld = (name: string) => Object.prototype.hasOwnProperty.call(keys, name);
  const tabs = opts?.knownTabs ?? [];
  const { tab, params } = parseHashGrammar(hash, tabs);

  const found = new Map<string, string[]>();
  const oldSegments: Array<{ name: string; segment: string }> = [];
  const kept: string[] = [];
  hash.replace(/^#/, '').split('&').forEach((segment, index) => {
    if (segment === '') return;
    const eq = segment.indexOf('=');
    const name = decode(eq === -1 ? segment : segment.slice(0, eq));
    if ((index === 0 && tab !== null) || !isOld(name)) {
      kept.push(segment);
      return;
    }
    oldSegments.push({ name, segment });
    // `key=` with no value names nothing, as in the shared grammar; a later duplicate wins, as there.
    if (eq === -1) found.set(name, []);
    else if (params[name]) found.set(name, params[name]);
  });
  if (oldSegments.length === 0) return hash;

  const keyOf = (name: string) => (opts?.hashPrefix ? `${opts.hashPrefix}.${name}` : name);
  const entries: FilterConditionGroup['conditions'] = [];
  const searches = new Map<string, string>();
  const unknown = new Set<string>();
  for (const [name, values] of found) {
    const meaning = keys[name]!(values);
    if (meaning === undefined) continue;
    if (meaning === null || ('conditions' in meaning && meaning.conditions.length === 0)) unknown.add(name);
    else if ('search' in meaning) searches.set(name, meaning.search);
    else entries.push(meaning);
  }

  const owned: Record<string, string[] | null> = {};
  const texts = new Set([...searches.values()].filter((text) => text !== ''));
  // One search cannot say two: neither is chosen for the user.
  const manySearches = texts.size > 1 && !params[keyOf('q')];
  if (!params[keyOf('q')] && texts.size === 1) owned[keyOf('q')] = [...texts];
  if (manySearches || (unknown.size > 0 && !params[keyOf('filters')])) {
    const lost = oldSegments.filter(({ name }) => manySearches || !searches.has(name));
    owned[keyOf('filters')] = [`${UNTRANSLATED}${lost.map(({ segment }) => segment).join('&')}`];
  } else if (!params[keyOf('filters')] && entries.length > 0) {
    const only = entries.length === 1 ? entries[0]! : null;
    owned[keyOf('filters')] = [encodeListFilter(only && 'conditions' in only ? only : { operator: 'AND', conditions: entries })];
  }
  const rest = kept.length > 0 ? `#${kept.join('&')}` : '';
  return Object.keys(owned).length > 0 ? writeHashKeys(rest, owned, tabs) : rest;
}
