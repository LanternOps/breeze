/**
 * PURE UniFi site -> org name suggestions. Same vein as the Pax8 company and
 * backup-provider customer suggestions (#12933), adapted for UniFi's shape:
 * the records are SITES, not clients, and several sites of one customer may
 * map to the same org, so cardinality is 'many_to_one' and two sites reaching
 * one org are not contested.
 *
 * Nothing here reads or writes the database: the caller loads the live sites
 * (GET /unifi/hosts) and the partner's mappable orgs (`loadMappableOrgs`), and
 * a person confirms each suggestion by saving the mapping
 * (PUT /unifi/mappings), which recomputes and authorizes it server-side.
 */
import {
  buildOrgSuggestions,
  type AutoMapOrgRow,
  type OrgSuggestion,
} from '../externalTenantMapping';

export interface UnifiSiteRowForMatch {
  unifiHostId: string;
  unifiSiteId: string;
  unifiSiteName: string;
}

export type UnifiSiteSuggestion = OrgSuggestion<{
  unifiHostId: string;
  unifiSiteId: string;
  unifiSiteName: string;
}>;

/**
 * The stable key for a discovered site within a host. Matches the web panel's
 * `mapKey` (`${hostId}::${siteId}`) and the route's submitted-key convention,
 * so a suggestion key and a selection key are the same string.
 */
export const unifiSiteKey = (row: { unifiHostId: string; unifiSiteId: string }): string =>
  `${row.unifiHostId}::${row.unifiSiteId}`;

/**
 * Suggestions for every unmapped live site of ONE integration. `rows` must be
 * all of the integration's unmapped live sites; `orgs` is the partner's
 * `loadMappableOrgs` result; `claimedOrgIds` are the orgs existing mappings of
 * this integration already hold, so a suggestion never double-books an org.
 */
export function buildUnifiSiteSuggestions(
  rows: readonly UnifiSiteRowForMatch[],
  orgs: readonly AutoMapOrgRow[],
  claimedOrgIds: ReadonlySet<string>,
): Map<string, UnifiSiteSuggestion> {
  const nameByKey = new Map(rows.map((r) => [unifiSiteKey(r), r.unifiSiteName]));
  return buildOrgSuggestions({
    records: rows.map((r) => ({ id: unifiSiteKey(r), name: r.unifiSiteName })),
    claimedOrgIds,
    orgs,
    describeRecord: (key) => {
      const row = rows.find((r) => unifiSiteKey(r) === key);
      return {
        unifiHostId: row?.unifiHostId ?? '',
        unifiSiteId: row?.unifiSiteId ?? '',
        unifiSiteName: nameByKey.get(key) ?? '',
      };
    },
    cardinality: 'many_to_one',
  });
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
