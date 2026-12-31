/**
 * The filter of the network asset list (#15699). Its conditions become SQL in a wave of their own (#15691); until then
 * every condition is refused by name, so nobody gets a page that ignored one.
 */
import { sql, type SQL } from 'drizzle-orm';
import { checkNetworkAssetFilter, type FilterConditionGroup } from '@breeze/shared';
import { invalidListQuery } from '../deviceListQuery/errors';
import type { NetworkAssetScope } from '../networkAssetScope';
import type { AssetJoin } from './assetBase';

/** The scanned ranges, a set of (org_id, range). */
export type ScannedRanges = SQL;

function firstField(group: FilterConditionGroup): string | null {
  for (const entry of group.conditions) {
    const field = 'conditions' in entry ? firstField(entry) : entry.field;
    if (field !== null) return field;
  }
  return null;
}

/** The condition of the caller's filter and the joins it reads. The read adds it to the scope condition with AND. */
export function compileNetworkAssetFilter(
  filter: FilterConditionGroup | null,
  _ctx: { scope: NetworkAssetScope; siteId: string | null; ranges: ScannedRanges | null },
): { where: SQL; needs: ReadonlySet<AssetJoin> } {
  if (filter) {
    const problem = checkNetworkAssetFilter(filter, 'api');
    if (problem) throw invalidListQuery(problem.reason, ['filter']);
    const field = firstField(filter);
    if (field !== null) throw invalidListQuery(`This list cannot be filtered by "${field}"`, ['filter']);
  }
  return { where: sql`true`, needs: new Set() };
}
