/**
 * The search of the network asset list (#15699): the text as typed, in any case, anywhere in the label, the host name,
 * the address, the MAC address, the manufacturer or the shown model.
 */
import { sql, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../../db/schema';
import { escapeLikePattern } from '../filterEngine';
import { assetAddressSql } from './assetBase';
import { shownModelSql } from './sort';

export function networkAssetSearch(search: string): SQL {
  const pattern = `%${escapeLikePattern(search)}%`;
  const da = discoveredAssets;
  const columns = [sql`${da.label}`, sql`${da.hostname}`, assetAddressSql(), sql`${da.macAddress}`, sql`${da.manufacturer}`, shownModelSql()];
  return sql`(${sql.join(columns.map((column) => sql`${column} ILIKE ${pattern}`), sql` OR `)})`;
}
