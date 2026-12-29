/**
 * The filter of the network asset list (#15701): the fields of `NETWORK_ASSET_FILTER_RULES`, each compared with the
 * value its column shows. `checkNetworkAssetFilter` refuses first, by name, what the contract does not know; values are
 * parameters. A negative operator keeps the rows without a value.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  checkNetworkAssetFilter,
  type FilterCondition,
  type FilterConditionGroup,
  type NetworkAssetFilterField,
} from '@breeze/shared';
import { devices, discoveredAssets, discoveryProfiles } from '../../db/schema';
import { invalidListQuery } from '../deviceListQuery/errors';
import { applyOperator, jsTrimSql, tagsContainsSQL } from '../filterEngine';
import type { NetworkAssetScope } from '../networkAssetScope';
import { assetAddressSql, assetLastSeenSql, collectionStateSql, monitoringSql, type AssetJoin } from './assetBase';

/** The scanned ranges, a set of (org_id, range): `scannedNetworksSql`. */
export type ScannedRanges = SQL;

type Compiled = { where: SQL; needs?: readonly AssetJoin[] };

/** A comparison of a column that can be empty: a negative one keeps the rows without a value. */
function compare(column: SQL, { operator, value }: FilterCondition): SQL {
  const compared = applyOperator(column, operator, value);
  return operator === 'notEquals' || operator === 'notIn' || operator === 'notContains'
    ? sql`${column} IS NULL OR ${compared}`
    : compared;
}

/** The address as `ip` sorts by it: without a mask. */
const address = (): SQL => sql`${assetAddressSql()}::inet`;

/**
 * An address outside every scanned range of the asset's OWN organization. Null, so not outside, without an address or
 * without a range to hold it against. The ranges are read once for each `outside`, as one object of organization and
 * ranges, and each asset looks its organization up in it.
 */
function outsideScannedNetworks(ranges: ScannedRanges | null): SQL {
  if (!ranges) throw new Error('the filter "outside" needs the scanned ranges');
  return sql`NOT (${address()} <<= ANY (((
    SELECT jsonb_object_agg(by_org.org_id, by_org.ranges)
      FROM (SELECT scanned.org_id, array_agg(scanned.range::text)::text AS ranges FROM (${ranges}) scanned GROUP BY scanned.org_id) by_org
  ) ->> ${discoveredAssets.orgId}::text)::inet[]))`;
}

function network(value: string, ranges: ScannedRanges | null): SQL {
  if (value === 'none') return sql`${discoveredAssets.ipAddress} IS NULL`;
  if (value === 'outside') return outsideScannedNetworks(ranges);
  return sql`${address()} <<= ${value}::inet`;
}

function tags({ operator, value }: FilterCondition): SQL {
  const column = sql`${discoveredAssets.tags}`;
  switch (operator) {
    case 'isEmpty': return sql`coalesce(cardinality(${column}), 0) = 0`;
    case 'isNotEmpty': return sql`coalesce(cardinality(${column}), 0) > 0`;
    case 'notContains': return sql`NOT ${tagsContainsSQL(column, value)}`;
    default: return tagsContainsSQL(column, value);
  }
}

function manufacturer(condition: FilterCondition): SQL {
  const column = sql`${discoveredAssets.manufacturer}`;
  // A text of spaces only is none, as in the order.
  if (condition.operator === 'isEmpty') return sql`coalesce(${jsTrimSql(column)}, '') = ''`;
  if (condition.operator === 'isNotEmpty') return sql`coalesce(${jsTrimSql(column)}, '') <> ''`;
  return compare(column, condition);
}

/** One condition that `checkNetworkAssetFilter` took. */
function compileCondition(condition: FilterCondition, ranges: ScannedRanges | null): Compiled {
  const field = condition.field as NetworkAssetFilterField;
  switch (field) {
    case 'organization': return { where: applyOperator(sql`${discoveredAssets.orgId}`, condition.operator, condition.value) };
    case 'site': return { where: applyOperator(sql`${discoveredAssets.siteId}`, condition.operator, condition.value) };
    case 'type': return { where: applyOperator(sql`${discoveredAssets.assetType}`, condition.operator, condition.value) };
    case 'approval': return { where: applyOperator(sql`${discoveredAssets.approvalStatus}`, condition.operator, condition.value) };
    case 'profile': return { where: compare(sql`${discoveryProfiles.id}`, condition), needs: ['profile'] };
    case 'monitoring': return { where: applyOperator(monitoringSql(), condition.operator, condition.value), needs: ['snmp', 'checks'] };
    case 'collection': return { where: applyOperator(collectionStateSql(), condition.operator, condition.value), needs: ['snmp'] };
    case 'lastSeen': return { where: applyOperator(assetLastSeenSql(), condition.operator, condition.value) };
    // The device the row shows, which is one of the asset's organization and site.
    case 'linked': return { where: sql`${devices.id} IS ${sql.raw(condition.value === true ? 'NOT NULL' : 'NULL')}`, needs: ['linkedDevice'] };
    case 'manufacturer': return { where: manufacturer(condition) };
    case 'tags': return { where: tags(condition) };
    case 'network': {
      const values = [condition.value as string | string[]].flat();
      return { where: sql.join(values.map((value) => network(value, ranges)), sql` OR `) };
    }
    case 'printerState':
    case 'runsOutWithinDays':
    case 'model':
      throw invalidListQuery(`This list cannot be filtered by "${field}"`, ['filter']);
    default: {
      const unknown: never = field;
      throw invalidListQuery(`This list cannot be filtered by "${String(unknown)}"`, ['filter']);
    }
  }
}

function compileGroup(group: FilterConditionGroup, ranges: ScannedRanges | null, needs: Set<AssetJoin>): SQL {
  // As in the device list, a group without conditions says nothing.
  if (group.conditions.length === 0) return sql`true`;
  const parts = group.conditions.map((entry) => {
    if ('conditions' in entry) return compileGroup(entry, ranges, needs);
    const compiled = compileCondition(entry, ranges);
    for (const join of compiled.needs ?? []) needs.add(join);
    return sql`(${compiled.where})`;
  });
  return sql`(${sql.join(parts, group.operator === 'OR' ? sql` OR ` : sql` AND `)})`;
}

/** The condition of the caller's filter and the joins it reads. The read adds it to the scope condition with AND. */
export function compileNetworkAssetFilter(
  filter: FilterConditionGroup | null,
  ctx: { scope: NetworkAssetScope; siteId: string | null; ranges: ScannedRanges | null },
): { where: SQL; needs: ReadonlySet<AssetJoin> } {
  const needs = new Set<AssetJoin>();
  if (!filter) return { where: sql`true`, needs };
  const problem = checkNetworkAssetFilter(filter, 'api');
  if (problem) throw invalidListQuery(problem.reason, ['filter']);
  return { where: compileGroup(filter, ctx.ranges, needs), needs };
}
