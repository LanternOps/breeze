// IOC scans page (`/security/scans`) hash grammar:
//
//   #scans[&state=active|ended][&device=<deviceId>][&page=<n>[&asOf=<time>]][&active=<n>]
//   | #threats[&page=<n>][&threat=<threatId>[&from=<list hash>]][&threats.filters=<filter>][&threats.q=<text>]
//   | #sweeps[&group=<groupId>]
//
// Built on lib/hashParams.ts. The tab token comes first; `group` selects one
// sweep group on the Sweeps tab, `threat` opens one threat on the Threats tab,
// and each means nothing elsewhere. `page` is the page of the threat list, also
// while one of its threats is open. `threats.filters` and `threats.q` are the shared
// filter bar's keys (`useThreatFilter.ts`): they stay in the address while a threat
// or another tab is open. `from` is the filter hash of the Threats page
// (`/security/vulnerabilities`) when the threat was opened there. On the Scans tab
// `page` is the page of the scan history, `asOf` the moment its first page was read
// (later pages show the list of that moment), and `active` the page of the running
// scans; the page keeps all of these in `view`. Parsers ignore
// unknown keys and malformed values; `encodeScansHash` emits exactly `#<tab>` when
// nothing else applies, and `writeScansHash` keeps the keys that are not in it.
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import type { ListHashOptions } from '../shared/list/useListHashState';
import { threatsHashAcrossOrgSwitch, threatsListLink } from './threatsHash';

export const SCANS_TABS = ['scans', 'threats', 'sweeps'] as const;
export type ScansTab = (typeof SCANS_TABS)[number];

const LIST_PREFIX = 'threats';
/** Where the Threats tab keeps its list's filter and search. `group` stays the sweeps' own key. */
export const THREATS_TAB_LINK: ListHashOptions = { hashPrefix: LIST_PREFIX, knownTabs: SCANS_TABS };

/** Filters and pages of the Scans tab; a default is left out. */
export interface ScansView {
  state?: 'active' | 'ended';
  device?: string;
  /** Page of the history. */
  page?: number;
  /** When the history's first page was read; only ever set with a later page. */
  asOf?: string;
  /** Page of the running scans. */
  active?: number;
}

export interface ScansHashState {
  tab: ScansTab;
  /** Sweep group id; only ever set on the Sweeps tab. */
  group: string | null;
  /** The threat that is open; only ever set on the Threats tab. */
  threat?: string;
  /** Page of the threat list; left out on page 1, and only ever set on the Threats tab. */
  page?: number;
  /** Filters of the Threats page it was opened from (`#` for none); null when it was opened here. */
  from?: string | null;
  /** Only ever set on the Scans tab, and only when it holds something. */
  view?: ScansView;
}

export const DEFAULT_SCANS_HASH_STATE: ScansHashState = { tab: 'scans', group: null };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pageOf = (value: string | undefined): number => (/^[1-9]\d{0,5}$/.test(value ?? '') ? Number(value) : 1);
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

function parseView(params: Record<string, string[]>): ScansView {
  const [state, device, asOf] = [params.state?.[0], params.device?.[0], params.asOf?.[0]];
  const [page, active] = [pageOf(params.page?.[0]), pageOf(params.active?.[0])];
  return {
    ...(state === 'active' || state === 'ended' ? { state } : {}),
    ...(device && GUID.test(device) ? { device } : {}),
    ...(page > 1 ? { page } : {}),
    ...(page > 1 && asOf && INSTANT.test(asOf) && !Number.isNaN(Date.parse(asOf)) ? { asOf } : {}),
    ...(active > 1 ? { active } : {}),
  };
}

/** `hash` may carry the leading `#` or not (useHashState strips it). */
export function parseScansHash(hash: string): ScansHashState {
  const { tab, params } = parseHashGrammar(hash, SCANS_TABS);
  const threat = params.threat?.[0];
  const page = tab === 'threats' ? pageOf(params.page?.[0]) : 1;
  const paged = page > 1 ? { page } : {};
  if (tab === 'threats' && threat) {
    const from = params.from?.[0];
    // Read and written anew, so that the way back holds list filters and nothing else.
    return { tab, group: null, ...paged, threat, from: from ? threatsListLink(from) || '#' : null };
  }
  if (tab === 'threats') return { tab, group: null, ...paged };
  if (tab !== 'sweeps') {
    const view = parseView(params);
    return { tab: 'scans', group: null, ...(Object.keys(view).length > 0 ? { view } : {}) };
  }
  const candidate = params.group?.[0];
  return { tab, group: candidate && GUID.test(candidate) ? candidate : null };
}

export function encodeScansHash(state: ScansHashState): string {
  if (state.tab === 'scans') {
    const { state: only, device, page = 1, asOf, active = 1 } = state.view ?? {};
    return writeHashKeys('#scans', {
      state: only ? [only] : null,
      device: device ? [device] : null,
      page: page > 1 ? [String(page)] : null,
      asOf: page > 1 && asOf ? [asOf] : null,
      active: active > 1 ? [String(active)] : null,
    }, SCANS_TABS);
  }
  const group = state.tab === 'sweeps' && state.group ? [state.group] : null;
  const page = state.tab === 'threats' && state.page && state.page > 1 ? [String(state.page)] : null;
  const threat = state.tab === 'threats' && state.threat ? [state.threat] : null;
  const from = threat && state.from ? [state.from] : null;
  return writeHashKeys(`#${state.tab}`, { group, page, threat, from }, SCANS_TABS);
}

/** The keys `encodeScansHash` writes. */
const OWN_KEYS: ReadonlySet<string> = new Set(['state', 'device', 'page', 'asOf', 'active', 'group', 'threat', 'from']);

const segmentsOf = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter((segment) => segment !== '');
/** The key of a `key=value` segment, '' for any other. */
const keyOf = (segment: string): string => segment.slice(0, Math.max(0, segment.indexOf('=')));
const isListKey = (segment: string): boolean => keyOf(segment).startsWith(`${LIST_PREFIX}.`);

/** The address with this state: every key that is not of the state stays, such as the threat list's filter. */
export function writeScansHash(currentHash: string, state: ScansHashState): string {
  const kept = segmentsOf(currentHash).filter((segment) => keyOf(segment) !== '' && !OWN_KEYS.has(keyOf(segment)));
  return [encodeScansHash(state), ...kept].join('&');
}

/**
 * The address of a link that was followed on the open page. One to a threat or
 * to another tab says nothing of the threat list, and leaves it as it was in
 * `before`, the address it was followed from. A link to the list itself
 * (`#threats`) shows what it says.
 */
export function adoptScansLink(hash: string, before: string): string {
  const segments = segmentsOf(hash);
  const to = parseScansHash(hash);
  if (segments.some(isListKey) || (to.tab === 'threats' && !to.threat)) return hash;
  // An anchor of the document, no address of this page.
  if (segments.length > 0 && keyOf(segments[0]!) === '' && !(SCANS_TABS as readonly string[]).includes(segments[0]!)) return hash;
  const from = parseScansHash(before);
  // The page is a place in the list on screen.
  const page = to.threat && !to.page && from.page ? [`page=${from.page}`] : [];
  const list = segmentsOf(before).filter(isListKey);
  if (page.length + list.length === 0) return hash;
  return `#${[...(segments.length > 0 ? segments : [to.tab]), ...page, ...list].join('&')}`;
}

/** What of the hash means the same in another organization: the Threats tab with its filter; null for nothing. */
export function scansHashAcrossOrgSwitch(hash: string): string | null {
  if (parseScansHash(hash).tab !== 'threats') return null;
  return writeHashKeys('#threats', threatsHashAcrossOrgSwitch(hash, THREATS_TAB_LINK), SCANS_TABS);
}

/** The address of one threat, opened from the Threats page; `list` is the hash that page had, its way back. */
export function threatHref(threatId: string, list: string): string {
  return `/security/scans${encodeScansHash({ tab: 'threats', group: null, threat: threatId, from: threatsListLink(list) || '#' })}`;
}
