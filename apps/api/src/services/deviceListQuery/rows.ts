/**
 * The row of each device list class (feature #13852): what a page statement
 * selects for one row and how that becomes a `DeviceSummary`.
 *
 * - agent: `devices` and its one-to-one tables (W1a);
 * - network: an approved, unlinked `discovered_assets` row (W3a1);
 * - manual: a non-retired, unlinked `manual_assets` row (W3a1).
 *
 * A network or manual row has no agent: every agent field is null, as
 * `GET /devices/network` and `GET /devices/manual` return them. The select
 * lists here read one row by id (`rowId` below); the statement that orders and
 * cuts the page is in `run.ts` (one class) and `classes.ts` (the union).
 */
import { sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { findWebPages, type DeviceSummary } from '@breeze/shared';
import {
  deviceCustomFieldValues,
  deviceDisks,
  deviceHardware,
  deviceHardwareHealth,
  deviceReliability,
  devices,
  deviceWarranty,
  discoveredAssets,
  manualAssets,
  organizations,
  sites,
} from '../../db/schema';
import { maskOidShapedModel } from '../assetIdentity';
import { deriveControlPlaneBlockListView } from '../controlPlaneBlockHealth';
import { reliabilityProvisionalSql } from '../reliabilityBaselineQueries';
import type { Reachability } from '../assetReachability';
import { reachabilityToListStatus } from '../assetReachability';
import { latestSampleSelect } from '../metricsStore';
import { lanIpSql } from './sort';

export type DeviceListField = 'disks' | 'warranty' | 'customFields';

/**
 * `devices` timestamps are `timestamp` without a zone, written in UTC; the raw
 * statement returns them as text, so a value with no zone is read as UTC (as
 * Drizzle's own mapper does for `GET /devices`), never as server-local time.
 */
export function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value).trim();
  const zoned = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const parsed = new Date(zoned);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

function isoDate(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function num(value: unknown): number | null {
  if (value == null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const str = (value: unknown): string | null => (value == null ? null : String(value));

const textList = (value: unknown): string[] => (Array.isArray(value) ? (value as unknown[]).map(String) : []);

// ---------------------------------------------------------------------------
// Agent rows

/**
 * `devices` under a second name: the guest VMs counted for a VM host's row.
 * Built per call, as the sort expressions are (`sort.ts`), for modules that
 * import the device routes with a partial schema.
 */
export const vmGuestTable = () => alias(devices, 'vm_guest');

/**
 * How many guest VMs a VM host has (#14585); null for any other row. Read for
 * the rows of the page only, in their own statement. `readable` is the list's
 * rule for what the caller may read, on `vmGuestTable` (`compileDeviceListQuery`):
 * row security does not know about site limits, so the condition carries them.
 */
function vmGuestTotalColumn(readable: SQL): SQL {
  const vmGuest = vmGuestTable();
  return sql`CASE WHEN ${devices.linkGroupRole} = 'host' THEN (SELECT count(*)::int FROM ${devices} AS ${vmGuest}
             WHERE ${vmGuest.linkGroupId} = ${devices.linkGroupId} AND ${vmGuest.linkGroupRole} = 'guest' AND ${readable}) END AS vm_guest_total`;
}

/**
 * The select list of one agent row (the page statement's aliases).
 * `vmGuestReadable`: which guests a VM host's total counts; without it the
 * total is not read (the export).
 */
export function agentRowColumns(fields: ReadonlySet<DeviceListField>, vmGuestReadable?: SQL): SQL {
  return sql`${devices.id} AS id, ${devices.orgId} AS org_id, ${organizations.name} AS org_name,
           ${devices.siteId} AS site_id, ${sites.name} AS site_name, ${devices.agentId} AS agent_id,
           ${devices.hostname} AS hostname, ${devices.displayName} AS display_name,
           ${devices.status}::text AS status, ${devices.maintenanceUntil} AS maintenance_until, ${devices.osType}::text AS os, ${devices.osVersion} AS os_version,
           ${devices.osBuild} AS os_build, ${devices.architecture} AS architecture, ${devices.deviceRole} AS device_role,
           ${devices.isHeadless} AS is_headless, ${devices.pendingReboot} AS pending_reboot,
           list_metric.cpu_percent AS cpu_percent, list_metric.ram_percent AS ram_percent,
           ${devices.batteryStatus} AS battery_status,
           ${deviceHardware.cpuModel} AS cpu_model, ${deviceHardware.cpuCores} AS cpu_cores,
           ${deviceHardware.ramTotalMb} AS ram_total_mb, ${deviceHardware.diskTotalGb} AS disk_total_gb,
           ${deviceHardware.serialNumber} AS serial_number, ${deviceHardware.productSku} AS product_sku,
           ${deviceHardware.model} AS hardware_model,
           ${devices.lastSeenAt} AS last_seen_at, ${devices.enrolledAt} AS enrolled_at,
           ${devices.agentVersion} AS agent_version, ${devices.watchdogVersion} AS watchdog_version,
           ${devices.helperVersion} AS helper_version, ${devices.agentServerUrl} AS agent_server_url,
           ${devices.lastSeenIp} AS wan_ip, ${lanIpSql()} AS lan_ip,
           ${devices.tags} AS tags, ${devices.lastUser} AS last_user, ${devices.uptimeSeconds} AS uptime_seconds,
           ${devices.desktopAccess} AS desktop_access, ${devices.activeVpns} AS active_vpns,
           ${deviceReliability.reliabilityScore} AS reliability_score,
           ${deviceHardwareHealth.health}::text AS hardware_health,
           ${devices.linkGroupId} AS link_group_id, ${devices.linkGroupRole} AS link_group_role,
           ${agentBadgeColumns()}
           ${vmGuestReadable ? sql`, ${vmGuestTotalColumn(vmGuestReadable)}` : sql``}
           ${fields.has('warranty') ? sql`, ${deviceWarranty.warrantyEndDate} AS warranty_end_date, ${deviceWarranty.status}::text AS warranty_status` : sql``}
           ${fields.has('disks') ? sql`, list_disks.disks AS disks` : sql``}
           ${fields.has('customFields') ? sql`, list_custom.custom_fields AS custom_fields` : sql``}`;
}

/**
 * The row badges of the old Devices list (#13863), as `GET /devices` selects
 * them (`routes/devices/core.ts`): columns of the device's own row and of the
 * reliability row this statement already joins, so no join and no per-row
 * read. Of the control-plane block record only its server-written
 * `reportedAt` is read, for `deriveControlPlaneBlockListView`.
 */
function agentBadgeColumns(): SQL {
  return sql`${devices.updateOfferWithheldReason} AS update_offer_withheld_reason,
           ${devices.updateAttemptTargetVersion} AS update_attempt_target_version,
           ${devices.updateAttemptStartedAt} AS update_attempt_started_at,
           ${devices.updateAttemptLastAt} AS update_attempt_last_at,
           ${devices.helperInstallIssue} AS helper_install_issue,
           ${devices.controlPlaneBlockKind} AS control_plane_block_kind,
           ${devices.controlPlaneBlock}->>'reportedAt' AS control_plane_block_reported_at,
           ${devices.possibleReplacementOfDeviceId} AS possible_replacement_of_device_id,
           ${devices.mainAgentSilentSince} AS main_agent_silent_since,
           ${devices.watchdogStatus}::text AS watchdog_status,
           ${deviceReliability.trendDirection}::text AS reliability_trend,
           ${reliabilityProvisionalSql} AS reliability_provisional`;
}

/** The joins `agentRowColumns` reads, after `FROM devices` (or a join to it). */
export function agentRowJoins(fields: ReadonlySet<DeviceListField>): SQL {
  return sql`
      LEFT JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
      LEFT JOIN ${sites} ON ${sites.id} = ${devices.siteId}
      LEFT JOIN ${deviceHardware} ON ${deviceHardware.deviceId} = ${devices.id}
      LEFT JOIN ${deviceReliability} ON ${deviceReliability.deviceId} = ${devices.id}
      LEFT JOIN ${deviceHardwareHealth} ON ${deviceHardwareHealth.deviceId} = ${devices.id}
      ${fields.has('warranty') ? sql`LEFT JOIN ${deviceWarranty} ON ${deviceWarranty.deviceId} = ${devices.id}` : sql``}
      LEFT JOIN LATERAL (
        ${latestSampleSelect(devices.id, ['cpuPercent', 'ramPercent'])}
      ) list_metric ON true
      ${fields.has('disks') ? sql`LEFT JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'id', ${deviceDisks.id}, 'mountPoint', ${deviceDisks.mountPoint},
                 'isOsVolume', ${deviceDisks.isOsVolume}, 'totalGb', ${deviceDisks.totalGb},
                 'usedGb', ${deviceDisks.usedGb}, 'freeGb', ${deviceDisks.freeGb},
                 'usedPercent', ${deviceDisks.usedPercent})
               ORDER BY ${deviceDisks.mountPoint}, ${deviceDisks.id}), '[]'::jsonb) AS disks
          FROM ${deviceDisks}
         WHERE ${deviceDisks.deviceId} = ${devices.id}
      ) list_disks ON true` : sql``}
      ${fields.has('customFields') ? sql`LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(v.field_key, coalesce(
                 to_jsonb(v.value_number), to_jsonb(v.value_date), to_jsonb(v.value_bool), to_jsonb(v.value_text))) AS custom_fields
          FROM ${deviceCustomFieldValues} v
         WHERE v.device_id = ${devices.id}
           AND (v.value_number IS NOT NULL OR v.value_date IS NOT NULL OR v.value_bool IS NOT NULL OR v.value_text IS NOT NULL)
      ) list_custom ON true` : sql``}`;
}

export function toAgentSummary(row: Record<string, unknown>, fields: ReadonlySet<DeviceListField>): DeviceSummary {
  const id = String(row.id);
  const summary: DeviceSummary = {
    rowId: `agent:${id}`,
    id,
    class: 'agent',
    orgId: String(row.org_id),
    orgName: str(row.org_name) ?? '',
    siteId: str(row.site_id),
    siteName: str(row.site_name),
    agentId: str(row.agent_id),
    hostname: String(row.hostname),
    displayName: str(row.display_name),
    status: String(row.status),
    maintenanceUntil: iso(row.maintenance_until),
    os: str(row.os),
    osVersion: str(row.os_version),
    osBuild: str(row.os_build),
    architecture: str(row.architecture),
    deviceRole: str(row.device_role),
    isHeadless: typeof row.is_headless === 'boolean' ? row.is_headless : null,
    pendingReboot: typeof row.pending_reboot === 'boolean' ? row.pending_reboot : null,
    cpuPercent: num(row.cpu_percent),
    ramPercent: num(row.ram_percent),
    batteryStatus: row.battery_status ?? null,
    cpuModel: str(row.cpu_model),
    cpuCores: num(row.cpu_cores),
    ramTotalMb: num(row.ram_total_mb),
    diskTotalGb: num(row.disk_total_gb),
    serialNumber: str(row.serial_number),
    productSku: str(row.product_sku),
    hardwareModel: str(row.hardware_model),
    lastSeenAt: iso(row.last_seen_at),
    enrolledAt: iso(row.enrolled_at),
    agentVersion: str(row.agent_version),
    watchdogVersion: str(row.watchdog_version),
    helperVersion: str(row.helper_version),
    agentServerUrl: str(row.agent_server_url),
    wanIp: str(row.wan_ip),
    lanIp: str(row.lan_ip),
    tags: textList(row.tags),
    lastUser: str(row.last_user),
    uptimeSeconds: num(row.uptime_seconds),
    desktopAccess: row.desktop_access ?? null,
    activeVpns: row.active_vpns ?? null,
    reliabilityScore: num(row.reliability_score),
    hardwareHealth: str(row.hardware_health),
    linkGroupId: str(row.link_group_id),
    linkGroupRole: str(row.link_group_role),
    updateOfferWithheldReason: str(row.update_offer_withheld_reason),
    updateAttemptTargetVersion: str(row.update_attempt_target_version),
    updateAttemptStartedAt: iso(row.update_attempt_started_at),
    updateAttemptLastAt: iso(row.update_attempt_last_at),
    helperInstallIssue: str(row.helper_install_issue),
    ...deriveControlPlaneBlockListView(str(row.control_plane_block_kind), str(row.control_plane_block_reported_at), new Date()),
    possibleReplacementOfDeviceId: str(row.possible_replacement_of_device_id),
    mainAgentSilentSince: iso(row.main_agent_silent_since),
    watchdogStatus: str(row.watchdog_status),
    reliabilityTrend: str(row.reliability_trend),
    reliabilityProvisional: row.reliability_provisional === true,
  };
  if (row.vm_guest_total !== undefined) summary.vmGuestTotal = num(row.vm_guest_total);
  if (fields.has('warranty')) {
    summary.warrantyEndDate = isoDate(row.warranty_end_date);
    summary.warrantyStatus = str(row.warranty_status);
  }
  if (fields.has('disks')) {
    summary.disks = Array.isArray(row.disks) ? (row.disks as NonNullable<DeviceSummary['disks']>) : [];
  }
  if (fields.has('customFields')) {
    const values = row.custom_fields;
    summary.customFields = typeof values === 'object' && values !== null && !Array.isArray(values)
      ? (values as Record<string, unknown>)
      : {};
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Network and manual rows

type AssetBase = Pick<DeviceSummary, 'rowId' | 'id' | 'class' | 'orgId' | 'orgName' | 'siteId' | 'siteName'
  | 'hostname' | 'displayName' | 'status' | 'lastSeenAt' | 'enrolledAt' | 'tags' | 'lanIp' | 'serialNumber'>;

/** An asset row: every agent field null; the optional heavy fields empty when asked for. */
function assetSummary(base: AssetBase, extra: Partial<DeviceSummary>, fields: ReadonlySet<DeviceListField>): DeviceSummary {
  const summary: DeviceSummary = {
    ...base,
    agentId: null,
    os: null,
    osVersion: null,
    osBuild: null,
    architecture: null,
    deviceRole: null,
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: null,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    productSku: null,
    hardwareModel: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...extra,
  };
  if (fields.has('warranty')) {
    summary.warrantyEndDate = null;
    summary.warrantyStatus = null;
  }
  if (fields.has('disks')) summary.disks = [];
  if (fields.has('customFields')) summary.customFields = {};
  return summary;
}

/** The select list and joins of one network row, after `FROM discovered_assets`. */
export function networkRowSelect(): { columns: SQL; joins: SQL } {
  const da = discoveredAssets;
  return {
    columns: sql`${da.id} AS id, ${da.orgId} AS org_id, ${organizations.name} AS org_name,
           ${da.siteId} AS site_id, ${sites.name} AS site_name,
           ${da.hostname} AS hostname, ${da.label} AS label, ${da.url} AS url,
           host(${da.ipAddress}) AS ip_address, ${da.macAddress} AS mac_address,
           ${da.assetType}::text AS asset_type, ${da.manufacturer} AS manufacturer, ${da.model} AS model,
           ${da.source}::text AS source, ${da.tags} AS tags, ${da.isOnline} AS is_online,
           ${da.lastSeenAt} AS last_seen_at, ${da.firstSeenAt} AS first_seen_at, ${da.openPorts} AS open_ports`,
    joins: sql`
      LEFT JOIN ${organizations} ON ${organizations.id} = ${da.orgId}
      LEFT JOIN ${sites} ON ${sites.id} = ${da.siteId}`,
  };
}

/**
 * A network row. Its status is the asset's reachability, derived as
 * `GET /devices/network` derives it; with none (an asset the reachability
 * read did not return), the same fallback that route's create echo uses.
 */
export function toNetworkSummary(
  row: Record<string, unknown>,
  reachability: Reachability | undefined,
  fields: ReadonlySet<DeviceListField>,
): DeviceSummary {
  const id = String(row.id);
  const label = str(row.label);
  const ip = str(row.ip_address);
  const lastSeenAt = iso(row.last_seen_at);
  const status = reachability
    ? reachabilityToListStatus(reachability)
    : lastSeenAt === null && row.source === 'manual'
      ? 'unknown'
      : row.is_online === true ? 'online' : 'offline';
  return assetSummary({
    rowId: `network:${id}`,
    id,
    class: 'network',
    orgId: String(row.org_id),
    orgName: str(row.org_name) ?? '',
    siteId: str(row.site_id),
    siteName: str(row.site_name),
    // Name precedence of the network list: label, hostname, URL, IP.
    hostname: label || str(row.hostname) || str(row.url) || ip || '',
    displayName: label,
    status,
    lastSeenAt,
    enrolledAt: iso(row.first_seen_at),
    tags: textList(row.tags),
    // A discovered asset's address is its LAN address; it has no WAN address.
    lanIp: ip,
    serialNumber: null,
  }, {
    assetType: str(row.asset_type) ?? 'unknown',
    manufacturer: str(row.manufacturer),
    model: maskOidShapedModel(str(row.model)),
    macAddress: str(row.mac_address),
    source: str(row.source),
    url: str(row.url),
    webPages: findWebPages(row.open_ports).pages,
  }, fields);
}

/** The select list and joins of one manual row, after `FROM manual_assets`. */
export function manualRowSelect(): { columns: SQL; joins: SQL } {
  const ma = manualAssets;
  return {
    columns: sql`${ma.id} AS id, ${ma.orgId} AS org_id, ${organizations.name} AS org_name,
           ${ma.siteId} AS site_id, ${sites.name} AS site_name, ${ma.name} AS name,
           ${ma.assetType}::text AS asset_type, ${ma.manufacturer} AS manufacturer, ${ma.model} AS model,
           ${ma.serialNumber} AS serial_number, ${ma.assetTag} AS asset_tag, ${ma.location} AS location,
           ${ma.tags} AS tags, ${ma.createdAt} AS created_at`,
    joins: sql`
      LEFT JOIN ${organizations} ON ${organizations.id} = ${ma.orgId}
      LEFT JOIN ${sites} ON ${sites.id} = ${ma.siteId}`,
  };
}

/** A manual row: no reachability, so its status is always `unknown`, as `GET /devices/manual` says. */
export function toManualSummary(row: Record<string, unknown>, fields: ReadonlySet<DeviceListField>): DeviceSummary {
  const id = String(row.id);
  const name = String(row.name);
  return assetSummary({
    rowId: `manual:${id}`,
    id,
    class: 'manual',
    orgId: String(row.org_id),
    orgName: str(row.org_name) ?? '',
    siteId: str(row.site_id),
    siteName: str(row.site_name),
    hostname: name,
    displayName: name,
    status: 'unknown',
    lastSeenAt: null,
    enrolledAt: iso(row.created_at),
    tags: textList(row.tags),
    lanIp: null,
    serialNumber: str(row.serial_number),
  }, {
    assetType: str(row.asset_type) ?? 'unknown',
    manufacturer: str(row.manufacturer),
    model: str(row.model),
    assetTag: str(row.asset_tag),
    location: str(row.location),
  }, fields);
}
