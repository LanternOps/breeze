// IOC scans page (`/security/scans`) hash grammar:
//
//   #scans | #threats[&threat=<threatId>[&from=<list hash>]] | #sweeps[&group=<groupId>]
//
// Built on lib/hashParams.ts. The tab token comes first; `group` selects one
// sweep group on the Sweeps tab, `threat` opens one threat on the Threats tab,
// and each means nothing elsewhere. `from` is the filter hash of the Threats page
// (`/security/vulnerabilities`) when the threat was opened there. Parsers ignore
// unknown keys and malformed values; the writer emits exactly `#<tab>` when no
// group applies (the page's tab buttons and their tests rely on that).
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { encodeThreatsHash, parseThreatsHash, type ThreatsHashState } from './threatsHash';

export const SCANS_TABS = ['scans', 'threats', 'sweeps'] as const;
export type ScansTab = (typeof SCANS_TABS)[number];

export interface ScansHashState {
  tab: ScansTab;
  /** Sweep group id; only ever set on the Sweeps tab. */
  group: string | null;
  /** The threat that is open; only ever set on the Threats tab. */
  threat?: string;
  /** Filters of the Threats page it was opened from (`#` for none); null when it was opened here. */
  from?: string | null;
}

export const DEFAULT_SCANS_HASH_STATE: ScansHashState = { tab: 'scans', group: null };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `hash` may carry the leading `#` or not (useHashState strips it). */
export function parseScansHash(hash: string): ScansHashState {
  const { tab, params } = parseHashGrammar(hash, SCANS_TABS);
  const threat = params.threat?.[0];
  if (tab === 'threats' && threat) {
    const from = params.from?.[0];
    // Read and written anew, so that the way back holds list filters and nothing else.
    return { tab, group: null, threat, from: from ? encodeThreatsHash(parseThreatsHash(from)) || '#' : null };
  }
  if (tab !== 'sweeps') return { tab: (tab as ScansTab | null) ?? 'scans', group: null };
  const candidate = params.group?.[0];
  return { tab, group: candidate && GUID.test(candidate) ? candidate : null };
}

export function encodeScansHash(state: ScansHashState): string {
  const group = state.tab === 'sweeps' && state.group ? [state.group] : null;
  const threat = state.tab === 'threats' && state.threat ? [state.threat] : null;
  const from = threat && state.from ? [state.from] : null;
  return writeHashKeys(`#${state.tab}`, { group, threat, from }, SCANS_TABS);
}

/** The address of one threat, opened from the Threats page with these filters. */
export function threatHref(threatId: string, filters: ThreatsHashState): string {
  const from = encodeThreatsHash(filters) || '#';
  return `/security/scans${encodeScansHash({ tab: 'threats', group: null, threat: threatId, from })}`;
}
