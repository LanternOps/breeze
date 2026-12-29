/**
 * The order of the network asset list (#15699): a fixed map of sort keys, each the value its column shows. Empty values
 * come last in both directions and the asset id settles ties, so a row has one place over all pages. Each key names
 * the joins it reads, so the statement that finds a page joins nothing else.
 */
import { sql, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../../db/schema';
import { invalidListQuery } from '../deviceListQuery/errors';
import { naturalName, sortDirection } from '../deviceListQuery/sort';
import { assetLastSeenSql, assetNameSql, type AssetJoin } from './assetBase';

interface SortKey {
  by: SQL[];
  needs?: AssetJoin[];
}

/** Built when asked for: a module that mocks the schema can still import this one. */
const SORT_KEYS: Readonly<Record<string, () => SortKey>> = {
  lastSeen: () => ({ by: [assetLastSeenSql()] }),
  name: () => ({ by: [naturalName(assetNameSql())] }),
};

export function networkAssetOrder(sortBy: string, dir: 'asc' | 'desc'): { orderBy: SQL; needs: ReadonlySet<AssetJoin> } {
  const key = Object.hasOwn(SORT_KEYS, sortBy) ? SORT_KEYS[sortBy]!() : null;
  if (!key) throw invalidListQuery(`This list cannot be sorted by "${sortBy}"`, ['sortBy']);
  const direction = sortDirection(dir);
  return {
    orderBy: sql.join([...key.by.map((expr) => sql`${expr} ${direction}`), sql`${discoveredAssets.id} ${direction}`], sql`, `),
    needs: new Set(key.needs),
  };
}
