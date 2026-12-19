// Discovery's hash grammar: `#<tab>`, and for the tabs that open on one site,
// `#<tab>/site/<id>` (spec 2026-12-19 §4.4). The network map's own grammar
// (`topology/topologyHash.ts`) puts the site in the same place, so one reader
// serves all three tabs. Kept out of DiscoveryPage so the link producer
// (`lib/siteLinks.ts`) and its test can use the real parser.

export const DISCOVERY_TABS = ['assets', 'profiles', 'jobs', 'topology', 'changes', 'baselines'] as const;
export type DiscoveryTab = (typeof DISCOVERY_TABS)[number];

/** The tabs that read a site from the hash. Baselines follow in a later wave. */
const SITE_TABS: readonly DiscoveryTab[] = ['topology', 'assets', 'changes'];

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
  const parts = raw.replace(/^#/, '').split('/');
  const first = parts[0] ?? '';
  const tab = (DISCOVERY_TABS as readonly string[]).includes(first) ? (first as DiscoveryTab) : 'assets';
  const siteId = SITE_TABS.includes(tab) && first === tab && parts[1] === 'site' ? (parts[2] ?? '') : null;
  return { tab, siteId };
}

/** The hash (no leading `#`) for a tab, on one site when given and the tab takes one. */
export function formatDiscoveryHash({ tab, siteId }: { tab: DiscoveryTab; siteId?: string | null }): string {
  return siteId && SITE_TABS.includes(tab) ? `${tab}/site/${siteId}` : tab;
}
