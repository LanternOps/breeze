// A list that wrote its order as `sort=-host` before it was an `ObjectList`
// still opens its old links: the page gives a map from each old name to the
// sort key it means now, and the hash is rewritten in place to the one form.
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';

/** Old name, as written in the hash, to the column sort key it means now. */
export type LegacySortKeys = Readonly<Record<string, string>>;

export interface LegacySortOptions {
  hashPrefix?: string;
  knownTabs?: readonly string[];
  legacySortKeys?: LegacySortKeys;
}

/**
 * The hash with an old `sort` (`-host`, or `host` for ascending) in today's
 * form (`name.desc`), every other segment kept. Returned unchanged when there
 * is none, and for a name the map does not know: the list reads that as no sort.
 */
export function translateLegacySort(hash: string, opts?: LegacySortOptions): string {
  const keys = opts?.legacySortKeys;
  if (!keys) return hash;
  const tabs = opts.knownTabs ?? [];
  const name = opts.hashPrefix ? `${opts.hashPrefix}.sort` : 'sort';
  const raw = parseHashGrammar(hash, tabs).params[name]?.join(',');
  if (!raw) return hash;
  const old = raw.startsWith('-') ? raw.slice(1) : raw;
  if (!Object.prototype.hasOwnProperty.call(keys, old)) return hash;
  return writeHashKeys(hash, { [name]: [`${keys[old]}.${raw.startsWith('-') ? 'desc' : 'asc'}`] }, tabs);
}
