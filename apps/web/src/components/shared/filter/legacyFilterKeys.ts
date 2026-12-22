// A list that kept its filter in keys of its own before `filters=` still opens
// its old links: the page gives a map from each old key to the condition it
// meant, and the hash is rewritten in place to the one form.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { encodeListFilter } from '../list/listFilterCodec';

/**
 * What one old key meant. `values` are its decoded values; a bare key
 * (`#hideNoise`) has none. Returns the condition, `undefined` when the value
 * narrows nothing (`noise=0`), or `null` when the value is not one the key
 * knows: the list then holds, as for any filter it cannot read.
 */
export type LegacyFilterKey = (values: string[]) => FilterCondition | null | undefined;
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
 * The hash with the old keys turned into one `filters` value, every other
 * segment kept. `filters` in the same link wins and the old keys are dropped.
 * Returns the hash unchanged when it names no old key.
 */
export function translateLegacyFilterKeys(hash: string, opts?: LegacyFilterOptions): string {
  const keys = opts?.legacyKeys;
  if (!keys) return hash;
  const isOld = (name: string) => Object.prototype.hasOwnProperty.call(keys, name);
  const tabs = opts?.knownTabs ?? [];
  const { tab, params } = parseHashGrammar(hash, tabs);

  const found = new Map<string, string[]>();
  const oldSegments: string[] = [];
  const kept: string[] = [];
  hash.replace(/^#/, '').split('&').forEach((segment, index) => {
    if (segment === '') return;
    const eq = segment.indexOf('=');
    const name = decode(eq === -1 ? segment : segment.slice(0, eq));
    if ((index === 0 && tab !== null) || !isOld(name)) {
      kept.push(segment);
      return;
    }
    oldSegments.push(segment);
    // `key=` with no value names nothing, as in the shared grammar; a later duplicate wins, as there.
    if (eq === -1) found.set(name, []);
    else if (params[name]) found.set(name, params[name]);
  });
  if (oldSegments.length === 0) return hash;

  const filterKey = opts?.hashPrefix ? `${opts.hashPrefix}.filters` : 'filters';
  const rest = kept.length > 0 ? `#${kept.join('&')}` : '';
  if (params[filterKey]) return rest;

  const conditions: FilterCondition[] = [];
  let unknown = false;
  for (const [name, values] of found) {
    const condition = keys[name]!(values);
    if (condition === null) unknown = true;
    else if (condition) conditions.push(condition);
  }
  const value = unknown
    ? `${UNTRANSLATED}${oldSegments.join('&')}`
    : encodeListFilter({ operator: 'AND', conditions } satisfies FilterConditionGroup);
  return value ? writeHashKeys(rest, { [filterKey]: [value] }, tabs) : rest;
}
