// Network page hash grammar (#14512):
//
//   #assets&site=<uuid>   #results&site=<uuid>   #templates&site=<uuid>
//   #add-network-asset&site=<uuid>   (the Assets tab with the add dialog open)
//
// The filters of a tab stand behind it and stay when another tab opens:
//   Assets   all=1  state=<state>  type=<asset type>  q=<search>  sort=[-]<column>
//   Results  checkType=<type>  checkStatus=<status>
//
// `#checks` is the old name of `#results`. Built on the shared parser/writer in
// lib/hashParams.ts: keys this file does not own are kept.
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';

export const MONITORING_TABS = ['assets', 'templates', 'results'] as const;
export type MonitoringTab = (typeof MONITORING_TABS)[number];
export type MonitoringView = MonitoringTab | 'add-network-asset';

const VIEW_TOKENS: readonly string[] = [...MONITORING_TABS, 'checks', 'add-network-asset'];

/** `hash` may carry the leading `#` or not. */
export function parseMonitoringHash(hash: string): { tab: MonitoringTab; addingAsset: boolean } {
  const { tab: token } = parseHashGrammar(hash, VIEW_TOKENS);
  if (token === 'checks') return { tab: 'results', addingAsset: false };
  const tab = MONITORING_TABS.find((id) => id === token) ?? 'assets';
  return { tab, addingAsset: token === 'add-network-asset' };
}

/**
 * The site key exactly as the hash spells it, or null when it names none. Not
 * shape-checked: a malformed key must reach the site resolver and show "not
 * found", never fall back to the unfiltered lists.
 */
export function parseMonitoringSite(hash: string): string | null {
  return parseHashGrammar(hash, VIEW_TOKENS).params.site?.[0] ?? null;
}

/** The hash (no leading `#`) with the site removed and everything else kept. */
export function monitoringWithoutSite(hash: string): string {
  return writeHashKeys(hash, { site: null }, VIEW_TOKENS).replace(/^#/, '');
}

/** Rewrite only the view and the site named in `next`; everything else in `current` stays. */
export function writeMonitoringHash(current: string, next: { view?: MonitoringView; siteId?: string | null }): string {
  const owned: Record<string, string[] | null> = {};
  if (next.siteId !== undefined) owned.site = next.siteId ? [next.siteId] : null;
  const written = writeHashKeys(current, owned, VIEW_TOKENS);
  if (next.view === undefined) return written;
  // The leading segment is the view; a segment without `=` that is not a known one is dropped with it.
  const pairs = written.replace(/^#/, '').split('&').filter((part) => part.includes('='));
  return `#${[next.view, ...pairs].join('&')}`;
}

const FILTER_KEYS = ['all', 'state', 'type', 'q', 'sort', 'checkType', 'checkStatus'] as const;
/** A filter that is not set has no key. */
export type MonitoringFilters = Partial<Record<(typeof FILTER_KEYS)[number], string>>;

export function readMonitoringFilters(hash: string): MonitoringFilters {
  const { params } = parseHashGrammar(hash, VIEW_TOKENS);
  const filters: MonitoringFilters = {};
  for (const key of FILTER_KEYS) {
    // A search may contain a comma, which the grammar splits.
    const value = params[key]?.join(',');
    if (value) filters[key] = value;
  }
  return filters;
}

/** The hash with the keys named in `patch` rewritten; an empty value takes a filter off. */
export function writeMonitoringFilters(current: string, patch: MonitoringFilters): string {
  const owned: Record<string, string[] | null> = {};
  for (const [key, value] of Object.entries(patch)) owned[key] = value ? [value] : null;
  return writeHashKeys(current, owned, VIEW_TOKENS);
}
