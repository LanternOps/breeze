/**
 * `GET /network/assets` (#15699, spec §8.3): one page of the network assets a caller sees, and the total.
 *
 * Page first, the rest after. The reads run one after another under one deadline, with the time limits of the device
 * list (`boundedRead`). The statements of 1, 2 and 4 carry `networkAssetScopeCondition`; 3 takes only ids that 1 found:
 *   1. the ids of the page, from narrow rows that join only what filter, search and order read;
 *   2. the other fields, for those ids;
 *   3. their reachability, by a read bounded in the same way;
 *   4. the total, unless `includeTotal` is false.
 * A read that runs too long is LIST_QUERY_TIMEOUT, never part of a page.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import type { NetworkAssetListAnswer, NetworkAssetListQuery } from '@breeze/shared';
import { discoveredAssets } from '../../db/schema';
import { loadReachability } from '../assetReachabilityLoader';
import { boundedRead, DEVICE_LIST_REQUEST_DEADLINE_MS } from '../deviceListQuery/run';
import { networkAssetScopeCondition, type NetworkAssetScope } from '../networkAssetScope';
import { assetBaseFrom, isMonitoredSql, type AssetJoin } from './assetBase';
import { compileNetworkAssetFilter } from './filter';
import { readNetworkAssetFields, toNetworkAssetListRow } from './rows';
import { scannedRangesFor } from './scannedNetworks';
import { networkAssetSearch } from './search';
import { networkAssetOrder } from './sort';

const MONITORED_NEEDS: readonly AssetJoin[] = ['snmp', 'checks'];

export async function runNetworkAssetList(
  { scope, query, now = new Date() }: { scope: NetworkAssetScope; query: NetworkAssetListQuery; now?: Date },
): Promise<NetworkAssetListAnswer> {
  const deadline = Date.now() + DEVICE_LIST_REQUEST_DEADLINE_MS;
  const { page, limit } = query;

  // Everything the request can be refused for, before any read and for every caller alike.
  const order = networkAssetOrder(query.sortBy, query.sortDir);
  const asked = query.filter ?? null;
  const filter = compileNetworkAssetFilter(asked, { scope, siteId: scope.siteId, ranges: scannedRangesFor(scope, asked) });
  const search = query.search ? networkAssetSearch(query.search) : undefined;

  // A caller restricted to no site at all (`restrictedToNothing`).
  if (scope.allowedSiteIds?.length === 0) return { data: [], page, limit, total: query.includeTotal ? 0 : null };

  const where = and(
    networkAssetScopeCondition(scope),
    query.monitored ? isMonitoredSql() : undefined,
    filter.where,
    search,
  ) as SQL;
  const matching = new Set<AssetJoin>([...filter.needs, ...(query.monitored ? MONITORED_NEEDS : [])]);

  const ids = await boundedRead(deadline, Date.now, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      ${filter.with}
      SELECT ${discoveredAssets.id} AS id
        FROM ${assetBaseFrom(scope, new Set([...matching, ...order.needs]))}
       WHERE ${where}
       ORDER BY ${order.orderBy}
       LIMIT ${limit} OFFSET ${(page - 1) * limit}`);
    return [...rows].map((row) => row.id);
  }, undefined, 'page');

  let data: NetworkAssetListAnswer['data'] = [];
  if (ids.length > 0) {
    const fields = await boundedRead(deadline, Date.now, (tx) => readNetworkAssetFields(tx, scope, ids), undefined, 'page');
    const reachability = await boundedRead(deadline, Date.now, (tx) => loadReachability(ids, now, tx), undefined, 'reachability');
    data = ids.flatMap((id) => {
      const row = fields.get(id);
      return row ? [toNetworkAssetListRow(row, reachability.get(id) ?? null)] : [];
    });
  }

  let total: number | null = null;
  if (query.includeTotal) {
    const [row] = await boundedRead(deadline, Date.now, (tx) => tx.execute<{ total: unknown }>(sql`
      ${filter.with}
      SELECT count(*) AS total FROM ${assetBaseFrom(scope, matching)} WHERE ${where}`), undefined, 'counts');
    total = Number(row?.total ?? 0);
  }
  return { data, page, limit, total };
}
