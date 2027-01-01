/**
 * One narrow row for each network asset (#15699, spec §8.2): `discovered_assets` with the joins a statement needs, and
 * the values that filter, order and cell share, each written once.
 *
 * No join multiplies a row. An asset has one SNMP enrollment here: the active one first, then the newest, then the
 * highest id. Its checks are added up before they are joined, and retired ones are left out.
 */
import { and, eq, inArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { NetworkAssetMonitoring, SnmpCollectionState } from '@breeze/shared';
import {
  devices,
  discoveredAssets,
  discoveryJobs,
  discoveryProfiles,
  networkMonitors,
  organizations,
  sites,
  snmpDevices,
} from '../../db/schema';
import { jsTrimSql } from '../filterEngine';
import type { NetworkAssetScope } from '../networkAssetScope';

/** What a filter, an order or a cell reads beyond `discovered_assets`. */
export type AssetJoin = 'snmp' | 'checks' | 'profile' | 'organization' | 'site' | 'linkedDevice';

export const ALL_ASSET_JOINS: ReadonlySet<AssetJoin> = new Set<AssetJoin>([
  'snmp', 'checks', 'profile', 'organization', 'site', 'linkedDevice',
]);

/** The asset's one enrollment: `asset_id` (null without one), `snmp_version`, `polling_interval`, `is_active`, `last_polled`, `last_status`. */
export const ASSET_SNMP_ALIAS = 'asset_snmp';
/** The asset's checks added up: `total` and `active`, both null without a check that counts. */
export const ASSET_CHECKS_ALIAS = 'asset_checks';

const snmp = sql.raw(ASSET_SNMP_ALIAS);
const checks = sql.raw(ASSET_CHECKS_ALIAS);

/** The organizations of the scope, on another table's own column. The asset's condition is `networkAssetScopeCondition`. */
function orgsOf(scope: NetworkAssetScope, column: AnyColumn): SQL | undefined {
  return and(scope.orgCondition(column as never), scope.orgId ? eq(column, scope.orgId) : undefined);
}

function joinOf(join: AssetJoin, scope: NetworkAssetScope, ids: readonly string[] | undefined): SQL {
  switch (join) {
    case 'snmp':
      return sql`LEFT JOIN (
        SELECT DISTINCT ON (${snmpDevices.orgId}, ${snmpDevices.assetId})
               ${snmpDevices.orgId}, ${snmpDevices.assetId}, ${snmpDevices.snmpVersion}, ${snmpDevices.pollingInterval},
               ${snmpDevices.isActive}, ${snmpDevices.lastPolled}, ${snmpDevices.lastStatus}
          FROM ${snmpDevices}
         WHERE ${and(sql`${snmpDevices.assetId} IS NOT NULL`, orgsOf(scope, snmpDevices.orgId), ids && inArray(snmpDevices.assetId, [...ids]))}
         ORDER BY ${snmpDevices.orgId}, ${snmpDevices.assetId}, ${snmpDevices.isActive} DESC, ${snmpDevices.createdAt} DESC,
                  ${snmpDevices.id} DESC
      ) ${snmp} ON ${snmp}.asset_id = ${discoveredAssets.id} AND ${snmp}.org_id = ${discoveredAssets.orgId}`;
    case 'checks':
      return sql`LEFT JOIN (
        SELECT ${networkMonitors.orgId}, ${networkMonitors.assetId}, count(*)::int AS total,
               (count(*) FILTER (WHERE ${networkMonitors.isActive}))::int AS active
          FROM ${networkMonitors}
         WHERE ${and(
           sql`${networkMonitors.assetId} IS NOT NULL AND ${networkMonitors.retiredAt} IS NULL`,
           orgsOf(scope, networkMonitors.orgId),
           ids && inArray(networkMonitors.assetId, [...ids]),
         )}
         GROUP BY ${networkMonitors.orgId}, ${networkMonitors.assetId}
      ) ${checks} ON ${checks}.asset_id = ${discoveredAssets.id} AND ${checks}.org_id = ${discoveredAssets.orgId}`;
    case 'profile':
      // The profile of the last scan that found the asset, while it is in the asset's organization and site.
      return sql`LEFT JOIN ${discoveryJobs} ON ${discoveryJobs.id} = ${discoveredAssets.lastJobId}
        LEFT JOIN ${discoveryProfiles} ON ${discoveryProfiles.id} = ${discoveryJobs.profileId}
          AND ${discoveryProfiles.orgId} = ${discoveredAssets.orgId} AND ${discoveryProfiles.siteId} = ${discoveredAssets.siteId}`;
    case 'organization':
      return sql`LEFT JOIN ${organizations} ON ${organizations.id} = ${discoveredAssets.orgId}`;
    case 'site':
      return sql`LEFT JOIN ${sites} ON ${sites.id} = ${discoveredAssets.siteId}`;
    case 'linkedDevice':
      return sql`LEFT JOIN ${devices} ON ${devices.id} = ${discoveredAssets.linkedDeviceId}
          AND ${devices.orgId} = ${discoveredAssets.orgId} AND ${devices.siteId} = ${discoveredAssets.siteId}`;
  }
}

/**
 * What follows FROM: the assets and only the joins asked for. The caller adds `networkAssetScopeCondition` to its WHERE.
 * `ids` keeps the enrollments and checks that are read to those assets.
 */
export function assetBaseFrom(scope: NetworkAssetScope, needs: ReadonlySet<AssetJoin>, ids?: readonly string[]): SQL {
  const joins = [...ALL_ASSET_JOINS].filter((join) => needs.has(join)).map((join) => joinOf(join, scope, ids));
  return sql.join([sql`${discoveredAssets}`, ...joins], sql` `);
}

const text = (expr: unknown): SQL => sql`nullif(${jsTrimSql(sql`${expr}`)}, '')`;

/** The address alone, without a mask. */
export const assetAddressSql = (): SQL => sql`host(${discoveredAssets.ipAddress})`;

/** The shown name: the label, else the host name, else the address, else the id. A text of spaces only is none. */
export const assetNameSql = (): SQL =>
  sql`coalesce(${text(discoveredAssets.label)}, ${text(discoveredAssets.hostname)}, ${assetAddressSql()}, ${discoveredAssets.id}::text)`;

/** Last seen, else the first sighting. */
export const assetLastSeenSql = (): SQL => sql`coalesce(${discoveredAssets.lastSeenAt}, ${discoveredAssets.firstSeenAt})`;

/** The shown name of the linked device. Needs `linkedDevice`. */
export const linkedDeviceNameSql = (): SQL => sql`coalesce(${text(devices.displayName)}, ${devices.hostname})`;

/** `networkAssetMonitoring` of `@breeze/shared`. Needs `snmp` and `checks`. */
export const monitoringSql = (): SQL<NetworkAssetMonitoring> => sql<NetworkAssetMonitoring>`(CASE
  WHEN ${snmp}.is_active OR ${checks}.active > 0 THEN 'active'
  WHEN ${snmp}.asset_id IS NOT NULL OR ${checks}.total > 0 THEN 'paused'
  ELSE 'none' END)`;

/** Active or paused. Needs `snmp` and `checks`. */
export const isMonitoredSql = (): SQL => sql`(${snmp}.asset_id IS NOT NULL OR ${checks}.total > 0)`;

/** `snmpCollectionState` of `@breeze/shared`; the integration test holds the two together for every input. Needs `snmp`. */
export const collectionStateSql = (): SQL<SnmpCollectionState> => sql<SnmpCollectionState>`(CASE
  WHEN ${snmp}.asset_id IS NULL THEN 'not_configured'
  WHEN NOT ${snmp}.is_active THEN 'paused'
  WHEN ${snmp}.last_status = 'no_template' THEN 'no_template'
  WHEN ${snmp}.last_status = 'no_agent_in_site' THEN 'no_agent'
  WHEN ${snmp}.last_polled IS NULL
    AND coalesce(${snmp}.last_status, '') NOT IN ('offline', 'warning', 'asset_missing', 'asset_no_site') THEN 'never_polled'
  WHEN ${snmp}.last_status = 'online' THEN 'collecting'
  WHEN ${snmp}.last_status = 'warning' AND ${snmp}.last_polled IS NOT NULL THEN 'partial'
  ELSE 'failing' END)`;
