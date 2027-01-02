/**
 * The order of the network asset list (#15699): a fixed map of sort keys, each the value its column shows. Empty values
 * come last in both directions and the asset id settles ties, so a row has one place over all pages. Each key names
 * the joins it reads, so the statement that finds a page joins nothing else.
 */
import { sql, type SQL } from 'drizzle-orm';
import { NETWORK_ASSET_APPROVALS, NETWORK_ASSET_MONITORING, SNMP_COLLECTION_STATES } from '@breeze/shared';
import { discoveredAssets, discoveryProfiles, organizations, sites } from '../../db/schema';
import { invalidListQuery } from '../deviceListQuery/errors';
import { naturalName, sortDirection } from '../deviceListQuery/sort';
import { jsTrimSql } from '../filterEngine';
import {
  ASSET_CHECKS_ALIAS,
  ASSET_SNMP_ALIAS,
  assetAddressSql,
  assetLastSeenSql,
  assetNameSql,
  collectionStateSql,
  linkedDeviceNameSql,
  monitoringSql,
  type AssetJoin,
} from './assetBase';

interface SortKey {
  by: SQL[];
  needs?: AssetJoin[];
}

/** The shown model: none where the stored one is an SNMP object id, as `maskOidShapedModel` reads it. */
export const shownModelSql = (): SQL =>
  sql`(CASE WHEN ${jsTrimSql(sql`${discoveredAssets.model}`)} !~ '^[.]?1([.][0-9]+)+$' THEN ${discoveredAssets.model} END)`;

/** The place of a value in a list of the contract. */
const placeIn = (list: readonly string[], value: SQL): SQL =>
  sql`(CASE ${value} ${sql.join(list.map((entry, place) => sql`WHEN ${entry} THEN ${place}::int`), sql` `)} END)`;

const snmp = sql.raw(ASSET_SNMP_ALIAS);
const checks = sql.raw(ASSET_CHECKS_ALIAS);

/** Built when asked for: a module that mocks the schema can still import this one. */
const SORT_KEYS: Readonly<Record<string, () => SortKey>> = {
  name: () => ({ by: [naturalName(assetNameSql())] }),
  organization: () => ({ by: [naturalName(sql`${organizations.name}`)], needs: ['organization'] }),
  site: () => ({ by: [naturalName(sql`${sites.name}`)], needs: ['site'] }),
  manufacturer: () => ({ by: [naturalName(sql`${discoveredAssets.manufacturer}`)] }),
  model: () => ({ by: [naturalName(shownModelSql())] }),
  linkedDevice: () => ({ by: [naturalName(linkedDeviceNameSql())], needs: ['linkedDevice'] }),
  profile: () => ({ by: [naturalName(sql`${discoveryProfiles.name}`)], needs: ['profile'] }),
  type: () => ({ by: [sql`${discoveredAssets.assetType}::text`] }),
  mac: () => ({ by: [sql`nullif(${discoveredAssets.macAddress}, '')`] }),
  // Without a mask, which would order before the address does.
  ip: () => ({ by: [sql`${assetAddressSql()}::inet`] }),
  approval: () => ({ by: [placeIn(NETWORK_ASSET_APPROVALS, sql`${discoveredAssets.approvalStatus}::text`)] }),
  monitoring: () => ({ by: [placeIn(NETWORK_ASSET_MONITORING, monitoringSql())], needs: ['snmp', 'checks'] }),
  collection: () => ({ by: [placeIn(SNMP_COLLECTION_STATES, collectionStateSql())], needs: ['snmp'] }),
  snmp: () => ({ by: [sql`${snmp}.last_polled`], needs: ['snmp'] }),
  // An asset without a check has no number here, so it comes last both ways.
  checks: () => ({ by: [sql`${checks}.active`, sql`${checks}.total`], needs: ['checks'] }),
  lastSeen: () => ({ by: [assetLastSeenSql()] }),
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
