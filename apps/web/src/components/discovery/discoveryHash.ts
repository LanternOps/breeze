// Discovery's hash grammar: `#<tab>`, and for the tabs that open on one site,
// `#<tab>/site/<id>` (spec 2026-12-19 §4.4). The network map's own grammar
// (`topology/topologyHash.ts`) puts the site in the same place, so one reader
// serves all three tabs. Kept out of DiscoveryPage so the link producer
// (`lib/siteLinks.ts`) and its test can use the real parser.
//
// The filters of a tab follow as `&<tab>.<key>=<value>` (`lib/hashParams.ts`):
// `#jobs&jobs.profile=<id>&jobs.status=failed`.

import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';

export const DISCOVERY_TABS = ['assets', 'profiles', 'jobs', 'topology', 'changes', 'baselines'] as const;
export type DiscoveryTab = (typeof DISCOVERY_TABS)[number];

/** The tabs that read a site from the hash. */
const SITE_TABS: readonly DiscoveryTab[] = ['profiles', 'topology', 'assets', 'changes', 'baselines'];

export interface DiscoveryHash {
  tab: DiscoveryTab;
  /**
   * The site key exactly as the hash spells it, or null when the hash names
   * none. Not shape-checked here: a malformed key must reach the site resolver
   * and show "not found", never fall back to the unfiltered list.
   */
  siteId: string | null;
}

export function parseDiscoveryHash(raw: string): DiscoveryHash {
  const parts = (raw.replace(/^#/, '').split('&')[0] ?? '').split('/');
  const first = parts[0] ?? '';
  const tab = (DISCOVERY_TABS as readonly string[]).includes(first) ? (first as DiscoveryTab) : 'assets';
  const siteId = SITE_TABS.includes(tab) && first === tab && parts[1] === 'site' ? (parts[2] ?? '') : null;
  return { tab, siteId };
}

/** Filter values of one tab, by their key without the tab's name. */
export type DiscoveryFilters = Partial<Record<string, string>>;

/** The hash (no leading `#`) for a tab, on one site when given and the tab takes one, with the tab's filters. */
export function formatDiscoveryHash({ tab, siteId, filters }: {
  tab: DiscoveryTab;
  siteId?: string | null;
  filters?: DiscoveryFilters;
}): string {
  const head = siteId && SITE_TABS.includes(tab) ? `${tab}/site/${siteId}` : tab;
  return writeDiscoveryFilters(head, tab, filters ?? {});
}

/** The filters the hash holds for `tab`. Keys of another tab are not this tab's filters. */
export function readDiscoveryFilters(raw: string, tab: DiscoveryTab): DiscoveryFilters {
  const prefix = `${tab}.`;
  const filters: DiscoveryFilters = {};
  for (const [key, values] of Object.entries(parseHashGrammar(raw, DISCOVERY_TABS).params)) {
    // A search may hold a comma, which the grammar splits.
    if (key.startsWith(prefix)) filters[key.slice(prefix.length)] = values.join(',');
  }
  return filters;
}

/** The hash (no leading `#`) with the given filters of `tab` set; an empty value removes the key. */
export function writeDiscoveryFilters(raw: string, tab: DiscoveryTab, filters: DiscoveryFilters): string {
  // The tab is always spelled out: a bare `/discovery` opens the assets, and its filters need that name before them.
  const current = parseHashGrammar(raw, DISCOVERY_TABS).tab === tab ? raw : tab;
  const owned = Object.fromEntries(
    Object.entries(filters).map(([key, value]) => [`${tab}.${key}`, value ? [value] : null]),
  );
  return writeHashKeys(current, owned, DISCOVERY_TABS).replace(/^#/, '');
}
