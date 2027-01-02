/**
 * `GET /network/assets/summary` (#15701, spec §8): the numbers of the tiles above the network asset lists, and the
 * sites, profiles and scanned networks their filter offers.
 *
 * Every number is the total of the list its tile opens: both read `assetBase.ts` under `networkAssetScopeCondition`.
 * Four reads run one after another under one deadline, with the time limits of the list. One that runs too long is
 * LIST_QUERY_TIMEOUT, never a part of the numbers.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import {
  NETWORK_ASSET_TYPES,
  SNMP_ATTENTION_STATES,
  type NetworkAssetApproval,
  type NetworkAssetMonitoring,
  type NetworkAssetSummary,
  type NetworkAssetType,
  type SnmpCollectionState,
} from '@breeze/shared';
import { discoveredAssets, discoveryProfiles, organizations, sites } from '../../db/schema';
import type { DeviceListReadName } from '../deviceListQuery/errors';
import { boundedRead, DEVICE_LIST_REQUEST_DEADLINE_MS } from '../deviceListQuery/run';
import { naturalName } from '../deviceListQuery/sort';
import { networkAssetScopeCondition, type NetworkAssetScope } from '../networkAssetScope';
import { assetBaseFrom, collectionStateSql, monitoringSql } from './assetBase';
import { scannedNetworksSql } from './scannedNetworks';

type AssetKind = {
  approval: NetworkAssetApproval;
  type: NetworkAssetType;
  monitoring: NetworkAssetMonitoring;
  collection: SnmpCollectionState;
  count: unknown;
};

const byOrgName = (): SQL => sql`${naturalName(sql`${organizations.name}`)}, ${organizations.id}`;

/** The assets counted by everything a tile tells apart: at most one row for each approval, type, monitoring and collection. */
const kindsSql = (scope: NetworkAssetScope): SQL => sql`
  SELECT ${discoveredAssets.approvalStatus} AS approval, ${discoveredAssets.assetType} AS type,
         ${monitoringSql()} AS monitoring, ${collectionStateSql()} AS collection, count(*) AS count
    FROM ${assetBaseFrom(scope, new Set(['snmp', 'checks']))}
   WHERE ${networkAssetScopeCondition(scope)}
   GROUP BY 1, 2, 3, 4`;

/** Every site that holds an asset the caller sees, also with a site named: the site field offers the others too. */
const sitesSql = (scope: NetworkAssetScope): SQL => sql`
  SELECT ${sites.id} AS id, held.org_id AS "orgId", ${sites.name} AS name, ${organizations.name} AS "orgName"
    FROM (
      SELECT DISTINCT ${discoveredAssets.orgId}, ${discoveredAssets.siteId}
        FROM ${discoveredAssets}
       WHERE ${networkAssetScopeCondition({ ...scope, siteId: null })}
    ) held
    JOIN ${sites} ON ${sites.id} = held.site_id
    JOIN ${organizations} ON ${organizations.id} = held.org_id
   ORDER BY ${byOrgName()}, ${naturalName(sql`${sites.name}`)}, ${sites.id}`;

/** The profiles that found an asset in view, with its number: what the filter `profile` finds. */
const profilesSql = (scope: NetworkAssetScope): SQL => sql`
  SELECT ${discoveryProfiles.id} AS id, ${discoveryProfiles.orgId} AS "orgId", ${discoveryProfiles.name} AS name,
         count(*) AS count
    FROM ${assetBaseFrom(scope, new Set(['profile']))}
   WHERE ${and(networkAssetScopeCondition(scope), sql`${discoveryProfiles.id} IS NOT NULL`)}
   GROUP BY ${discoveryProfiles.id}
   ORDER BY ${naturalName(sql`${discoveryProfiles.name}`)}, ${discoveryProfiles.id}`;

const networksSql = (scope: NetworkAssetScope, profileId: string | null): SQL => sql`
  SELECT scanned.range::text AS cidr, scanned.org_id AS "orgId", ${organizations.name} AS "orgName"
    FROM (${scannedNetworksSql(scope, profileId ? [[profileId]] : [])}) scanned
    JOIN ${organizations} ON ${organizations.id} = scanned.org_id
   ORDER BY ${byOrgName()}, scanned.range`;

export async function runNetworkAssetSummary(
  { scope, profileId }: { scope: NetworkAssetScope; profileId: string | null },
): Promise<NetworkAssetSummary> {
  const deadline = Date.now() + DEVICE_LIST_REQUEST_DEADLINE_MS;
  const summary: NetworkAssetSummary = {
    total: 0,
    approval: { pending: 0, approved: 0, dismissed: 0 },
    pendingByType: [],
    monitoring: { configured: 0, active: 0, paused: 0, attention: 0 },
    sites: [],
    profiles: [],
    networks: [],
  };
  // A caller restricted to no site at all (`restrictedToNothing`).
  if (scope.allowedSiteIds?.length === 0) return summary;

  const read = async <T extends Record<string, unknown>>(statement: SQL, name: DeviceListReadName): Promise<T[]> =>
    [...await boundedRead(deadline, Date.now, (tx) => tx.execute<T>(statement), undefined, name)] as T[];

  const pending = new Map<NetworkAssetType, number>();
  for (const kind of await read<AssetKind>(kindsSql(scope), 'counts')) {
    const count = Number(kind.count);
    summary.total += count;
    summary.approval[kind.approval] += count;
    if (kind.approval === 'pending') pending.set(kind.type, (pending.get(kind.type) ?? 0) + count);
    if (kind.monitoring !== 'none') {
      summary.monitoring.configured += count;
      summary.monitoring[kind.monitoring] += count;
    }
    if (SNMP_ATTENTION_STATES.includes(kind.collection)) summary.monitoring.attention += count;
  }
  summary.pendingByType = NETWORK_ASSET_TYPES.flatMap((type) => {
    const count = pending.get(type);
    return count ? [{ type, count }] : [];
  });

  // What a filter can refer to; the log line of a timeout has no closer name for them.
  summary.sites = await read<NetworkAssetSummary['sites'][number]>(sitesSql(scope), 'references');
  summary.profiles = (await read<{ id: string; orgId: string; name: string; count: unknown }>(profilesSql(scope), 'references'))
    .map((profile) => ({ ...profile, count: Number(profile.count) }));
  summary.networks = await read<NetworkAssetSummary['networks'][number]>(networksSql(scope, profileId), 'references');
  return summary;
}
