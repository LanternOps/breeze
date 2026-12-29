/**
 * The scanned networks (#15701, spec §5.3): the valid IPv4 ranges of the profiles that found the assets in view, once
 * for each organization. "In view" is the scope of the caller with the site it names, and the profiles that are asked
 * for. The filter value `outside` and the summary's `networks` both read them here.
 */
import { and, inArray, sql, type SQL } from 'drizzle-orm';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { discoveryProfiles } from '../../db/schema';
import { jsTrimSql } from '../filterEngine';
import { networkAssetScopeCondition, type NetworkAssetScope } from '../networkAssetScope';
import { assetBaseFrom } from './assetBase';
import type { ScannedRanges } from './filter';

const OCTET = '(25[0-5]|2[0-4][0-9]|[01]?[0-9]?[0-9])';
/** What `parseCidr` of the web's `topologySubnets.ts` reads: four octets, and a prefix up to 32 or none. */
const IPV4_RANGE = `^${OCTET}([.]${OCTET}){3}(/(3[0-2]|[0-2]?[0-9]))?$`;

/** The range as `parseCidr` reads it: a bare address is a /32, host bits are cut off. Null where it reads none. */
function rangeSql(subnet: SQL): SQL {
  const written = jsTrimSql(sql`${jsTrimSql(sql`split_part(${subnet}, '/', 1)`)} || coalesce(substring(${subnet} from '/.*$'), '')`);
  // The CASE keeps a text that is no range away from the cast.
  return sql`(CASE WHEN ${written} ~ ${sql.raw(`'${IPV4_RANGE}'`)} THEN network((${written})::inet) END)`;
}

/** A set of (org_id uuid, range cidr) without repeats. */
export function scannedNetworksSql(scope: NetworkAssetScope, profileIds: ReadonlyArray<readonly string[]> = []): ScannedRanges {
  const inView = and(
    networkAssetScopeCondition(scope),
    sql`${discoveryProfiles.id} IS NOT NULL`,
    ...profileIds.map((ids) => inArray(discoveryProfiles.id, [...ids])),
  );
  return sql`
    SELECT DISTINCT found.org_id, found.range
      FROM (
        SELECT found_by.org_id, ${rangeSql(sql`subnet.written`)} AS range
          FROM (
            SELECT ${discoveryProfiles.orgId} AS org_id, ${discoveryProfiles.subnets} AS subnets
              FROM ${assetBaseFrom(scope, new Set(['profile']))}
             WHERE ${inView}
             GROUP BY ${discoveryProfiles.id}
          ) found_by
          CROSS JOIN LATERAL unnest(found_by.subnets) AS subnet(written)
      ) found
     WHERE found.range IS NOT NULL`;
}

/** The profiles each condition `profile` with `equals` or `in` at the top of an AND leaves; the ranges are those of the profiles in all of them. */
function chosenProfiles(filter: FilterConditionGroup | null): string[][] {
  if (filter?.operator !== 'AND') return [];
  return filter.conditions
    .filter((entry): entry is FilterCondition => !('conditions' in entry) && entry.field === 'profile'
      && (entry.operator === 'equals' || entry.operator === 'in'))
    .map(({ value }) => [value as string | string[]].flat());
}

/** The ranges that `outside` in this filter holds an asset against. Building them reads nothing. */
export const scannedRangesFor = (scope: NetworkAssetScope, filter: FilterConditionGroup | null): ScannedRanges =>
  scannedNetworksSql(scope, chosenProfiles(filter));
