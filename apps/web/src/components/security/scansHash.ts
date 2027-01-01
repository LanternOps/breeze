// IOC scans page (`/security/scans`) hash grammar:
//
//   #scans[&state=active|ended][&device=<deviceId>][&page=<n>[&asOf=<time>]][&active=<n>]
//   | #sweeps[&group=<groupId>]
//
// Built on lib/hashParams.ts. The tab token comes first; `group` selects one
// sweep group on the Sweeps tab and means nothing elsewhere. On the Scans tab
// `page` is the page of the scan history, `asOf` the moment its first page was read
// (later pages show the list of that moment), and `active` the page of the running
// scans; the page keeps all of these in `view`. Parsers ignore
// unknown keys and malformed values; `encodeScansHash` emits exactly `#<tab>` when
// nothing else applies, and `writeScansHash` keeps the keys that are not in it.
// `#threats` was a third tab; `threats/oldThreatLinks.ts` reads its addresses.
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';

export const SCANS_TABS = ['scans', 'sweeps'] as const;
export type ScansTab = (typeof SCANS_TABS)[number];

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
  return writeHashKeys('#sweeps', { group: state.group ? [state.group] : null }, SCANS_TABS);
}

/** The keys `encodeScansHash` writes. */
const OWN_KEYS: ReadonlySet<string> = new Set(['state', 'device', 'page', 'asOf', 'active', 'group']);

const segmentsOf = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter((segment) => segment !== '');
/** The key of a `key=value` segment, '' for any other. */
const keyOf = (segment: string): string => segment.slice(0, Math.max(0, segment.indexOf('=')));

/** The address with this state: every key that is not of the state stays. */
export function writeScansHash(currentHash: string, state: ScansHashState): string {
  const kept = segmentsOf(currentHash).filter((segment) => keyOf(segment) !== '' && !OWN_KEYS.has(keyOf(segment)));
  return [encodeScansHash(state), ...kept].join('&');
}
