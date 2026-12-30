/**
 * PURE UniFi site -> org name suggestions. Same vein as the Pax8 company and
 * backup-provider customer suggestions (#12933), adapted for UniFi's shape:
 * the records are SITES, not clients, and several sites of one customer may
 * map to the same org, so cardinality is 'many_to_one' and two sites reaching
 * one org are not contested.
 *
 * Matching order: the UniFi HOST name is the primary signal (hosts are named
 * with the customer's short code, e.g. "CCFSC"), the SITE name is the fallback
 * (some sites carry their own code, e.g. "HPBA" under a generic host). The
 * host name is tried first across all tiers; only on a complete miss does the
 * site name get its turn. `matchedOn` records which field produced the hit so
 * the UI can show the meaningful name instead of "Default".
 *
 * Nothing here reads or writes the database: the caller loads the live sites
 * (GET /unifi/hosts) and the partner's mappable orgs (`loadMappableOrgs`), and
 * a person confirms each suggestion by saving the mapping
 * (PUT /unifi/mappings), which recomputes and authorizes it server-side.
 */
import { exactOrgMatchKey, normalizeOrgMatchName, orgCodeFromName } from '@breeze/shared';
import {
  buildOrgSuggestions,
  type AutoMapOrgRow,
  type OrgSuggestion,
} from '../externalTenantMapping';

export interface UnifiSiteRowForMatch {
  unifiHostId: string;
  unifiSiteId: string;
  unifiSiteName: string;
  /** The UniFi host's name — the primary match signal. */
  unifiHostName: string;
}

export type UnifiSiteSuggestion = OrgSuggestion<{
  unifiHostId: string;
  unifiSiteId: string;
  unifiSiteName: string;
  unifiHostName: string;
}> & {
  /** Which field produced the match: the host name (primary) or the site name (fallback). */
  matchedOn?: 'host' | 'site';
};

/**
 * The stable key for a discovered site within a host. Matches the web panel's
 * `mapKey` (`${hostId}::${siteId}`) and the route's submitted-key convention,
 * so a suggestion key and a selection key are the same string.
 */
export const unifiSiteKey = (row: { unifiHostId: string; unifiSiteId: string }): string =>
  `${row.unifiHostId}::${row.unifiSiteId}`;

/**
 * The set of match keys a host name could produce across all three tiers.
 * Used to attribute a suggestion's matchKey back to the host name vs the site
 * name fallback.
 */
function hostNameKeys(hostName: string): Set<string> {
  const keys = new Set<string>();
  const exact = exactOrgMatchKey(hostName);
  if (exact) keys.add(exact);
  const normalized = normalizeOrgMatchName(hostName);
  if (normalized) keys.add(normalized);
  const code = orgCodeFromName(hostName);
  const codeKey = normalizeOrgMatchName(code ?? hostName);
  if (codeKey) keys.add(codeKey);
  return keys;
}

/**
 * Suggestions for every unmapped live site of ONE integration. `rows` must be
 * all of the integration's unmapped live sites; `orgs` is the partner's
 * `loadMappableOrgs` result; `claimedOrgIds` are the orgs existing mappings of
 * this integration already hold, so a suggestion never double-books an org.
 *
 * Each site is matched on its HOST name first, falling back to the SITE name.
 * The returned suggestions carry `matchedOn` so the UI can show the field that
 * actually matched.
 */
export function buildUnifiSiteSuggestions(
  rows: readonly UnifiSiteRowForMatch[],
  orgs: readonly AutoMapOrgRow[],
  claimedOrgIds: ReadonlySet<string>,
): Map<string, UnifiSiteSuggestion> {
  const rowByKey = new Map(rows.map((r) => [unifiSiteKey(r), r]));
  const suggestions = buildOrgSuggestions({
    records: rows.map((r) => ({
      id: unifiSiteKey(r),
      name: r.unifiHostName,
      fallbackName: r.unifiSiteName,
    })),
    claimedOrgIds,
    orgs,
    describeRecord: (key) => {
      const row = rowByKey.get(key);
      return {
        unifiHostId: row?.unifiHostId ?? '',
        unifiSiteId: row?.unifiSiteId ?? '',
        unifiSiteName: row?.unifiSiteName ?? '',
        unifiHostName: row?.unifiHostName ?? '',
      };
    },
    cardinality: 'many_to_one',
  });

  // Attribute each suggestion's matchKey to the host name or the site name.
  const out = new Map<string, UnifiSiteSuggestion>();
  for (const [key, s] of suggestions) {
    const row = rowByKey.get(key);
    const hostKeys = row ? hostNameKeys(row.unifiHostName) : new Set<string>();
    const matchedOn: 'host' | 'site' = hostKeys.has(s.matchKey) ? 'host' : 'site';
    out.set(key, { ...s, matchedOn });
  }
  return out;
}

/**
 * How many of the given unmapped sites carry a confirmable-or-reviewable
 * suggestion. `unmapped` is the denominator the card shows; `suggested` counts
 * both plain matches and ambiguous rows (a person still decides the latter).
 */
export function summarizeUnifiSiteSuggestions(
  rows: readonly UnifiSiteRowForMatch[],
  suggestions: ReadonlyMap<string, UnifiSiteSuggestion>,
): { unmapped: number; suggested: number } {
  let suggested = 0;
  for (const row of rows) {
    const s = suggestions.get(unifiSiteKey(row));
    if (s && (s.status === 'match' || s.status === 'ambiguous')) suggested += 1;
  }
  return { unmapped: rows.length, suggested };
}
