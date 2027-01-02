/** The fields of a page of the network asset list (#15699), read for the page's ids only. */
import { and, inArray, sql } from 'drizzle-orm';
import {
  findWebPages,
  type NetworkAssetApproval,
  type NetworkAssetListRow,
  type NetworkAssetMonitoring,
  type NetworkAssetReachability,
  type NetworkAssetType,
  type SnmpCollectionState,
} from '@breeze/shared';
import { devices, discoveredAssets, discoveryProfiles, organizations, sites } from '../../db/schema';
import { maskOidShapedModel, nicVendorFromMac } from '../assetIdentity';
import { iso } from '../deviceListQuery/rows';
import type { FilterQueryTx } from '../filterEngine';
import { networkAssetScopeCondition, type NetworkAssetScope } from '../networkAssetScope';
import {
  ALL_ASSET_JOINS,
  ASSET_CHECKS_ALIAS,
  ASSET_SNMP_ALIAS,
  assetAddressSql,
  assetBaseFrom,
  assetNameSql,
  collectionStateSql,
  linkedDeviceNameSql,
  monitoringSql,
} from './assetBase';

type AssetFieldRow = {
  id: string;
  name: string;
  org_id: string;
  org_name: string | null;
  site_id: string;
  site_name: string | null;
  ip_address: string | null;
  manufacturer: string | null;
  model: string | null;
  label: string | null;
  hostname: string | null;
  mac_address: string | null;
  asset_type: NetworkAssetType;
  approval_status: NetworkAssetApproval;
  linked_device_id: string | null;
  linked_device_name: string | null;
  profile_id: string | null;
  profile_name: string | null;
  tags: string[] | null;
  open_ports: unknown;
  first_seen_at: string | Date;
  last_seen_at: string | Date | null;
  monitoring: NetworkAssetMonitoring;
  collection: SnmpCollectionState;
  has_snmp: boolean;
  snmp_version: string | null;
  snmp_interval: number | null;
  snmp_last_polled: string | Date | null;
  snmp_active: boolean | null;
  checks_total: number;
  checks_active: number;
};

/** The fields of these assets by id. An asset that left the caller's scope since the page was found has no entry. */
export async function readNetworkAssetFields(
  tx: FilterQueryTx,
  scope: NetworkAssetScope,
  ids: readonly string[],
): Promise<Map<string, AssetFieldRow>> {
  const da = discoveredAssets;
  const snmp = sql.raw(ASSET_SNMP_ALIAS);
  const checks = sql.raw(ASSET_CHECKS_ALIAS);
  const rows = await tx.execute<AssetFieldRow>(sql`
    SELECT ${da.id} AS id, ${assetNameSql()} AS name, ${da.orgId} AS org_id, ${organizations.name} AS org_name,
           ${da.siteId} AS site_id, ${sites.name} AS site_name, ${assetAddressSql()} AS ip_address,
           ${da.manufacturer} AS manufacturer, ${da.model} AS model, ${da.label} AS label, ${da.hostname} AS hostname,
           ${da.macAddress} AS mac_address, ${da.assetType} AS asset_type, ${da.approvalStatus} AS approval_status,
           ${devices.id} AS linked_device_id, ${linkedDeviceNameSql()} AS linked_device_name,
           ${discoveryProfiles.id} AS profile_id, ${discoveryProfiles.name} AS profile_name,
           ${da.tags} AS tags, ${da.openPorts} AS open_ports, ${da.firstSeenAt} AS first_seen_at, ${da.lastSeenAt} AS last_seen_at,
           ${monitoringSql()} AS monitoring, ${collectionStateSql()} AS collection,
           ${snmp}.asset_id IS NOT NULL AS has_snmp, ${snmp}.snmp_version AS snmp_version, ${snmp}.polling_interval AS snmp_interval,
           ${snmp}.last_polled AS snmp_last_polled, ${snmp}.is_active AS snmp_active,
           coalesce(${checks}.total, 0) AS checks_total, coalesce(${checks}.active, 0) AS checks_active
      FROM ${assetBaseFrom(scope, ALL_ASSET_JOINS, ids)}
     WHERE ${and(networkAssetScopeCondition(scope), inArray(da.id, [...ids]))}`);
  return new Map([...rows].map((row) => [row.id, row]));
}

/** The contract's part of what the loader knows; its `detail` belongs to the record page. */
function shownReachability(known: NetworkAssetReachability | null): NetworkAssetReachability | null {
  return known && { state: known.state, source: known.source, observedAt: known.observedAt, lastKnown: known.lastKnown };
}

export function toNetworkAssetListRow(row: AssetFieldRow, reachability: NetworkAssetReachability | null): NetworkAssetListRow {
  return {
    id: row.id,
    name: row.name,
    orgId: row.org_id,
    orgName: row.org_name ?? '',
    siteId: row.site_id,
    siteName: row.site_name,
    ipAddress: row.ip_address,
    manufacturer: row.manufacturer,
    model: maskOidShapedModel(row.model),
    facts: {
      label: row.label,
      hostname: row.hostname,
      macAddress: row.mac_address,
      nicVendor: nicVendorFromMac(row.mac_address),
      type: row.asset_type,
      approvalStatus: row.approval_status,
      linkedDevice: row.linked_device_id ? { id: row.linked_device_id, name: row.linked_device_name ?? row.linked_device_id } : null,
      profile: row.profile_id ? { id: row.profile_id, name: row.profile_name ?? row.profile_id } : null,
      tags: row.tags ?? [],
      webPages: findWebPages(row.open_ports),
      firstSeenAt: iso(row.first_seen_at)!,
      lastSeenAt: iso(row.last_seen_at),
      reachability: shownReachability(reachability),
      monitoring: row.monitoring,
      collection: row.collection,
      snmp: row.has_snmp
        ? {
          version: row.snmp_version,
          intervalSeconds: row.snmp_interval,
          lastPolledAt: iso(row.snmp_last_polled),
          isActive: row.snmp_active === true,
        }
        : null,
      checks: { total: Number(row.checks_total), active: Number(row.checks_active) },
    },
  };
}
