/**
 * The Devices page's action handlers and dialogs take the old list's `Device`
 * row. While the new list (`DeviceListView`) is the default, its
 * rows are handed to those handlers in that shape. Only fields the list summary
 * carries are filled; the rest stay absent, as on any row from an older API.
 */
import type { DeviceRole } from '@/lib/deviceRoles';
import type { DeviceRow } from '../../../lib/deviceList/types';
import type { Device, DeviceStatus, OSType } from '../deviceTypes';

const linkRole = (role: string | null): Device['linkGroupRole'] =>
  role === 'host' || role === 'guest' ? role : null;

export function deviceRowToLegacyDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    deviceClass: row.class,
    hostname: row.hostname,
    displayName: row.displayName ?? undefined,
    os: (row.os ?? '') as OSType,
    osVersion: row.osVersion ?? '',
    osBuild: row.osBuild ?? undefined,
    architecture: row.architecture ?? undefined,
    status: row.status as DeviceStatus,
    maintenanceUntil: row.maintenanceUntil ?? null,
    cpuPercent: row.cpuPercent,
    ramPercent: row.ramPercent,
    lastSeen: row.lastSeenAt ?? '',
    orgId: row.orgId,
    orgName: row.orgName,
    siteId: row.siteId ?? '',
    siteName: row.siteName ?? '',
    agentVersion: row.agentVersion ?? '',
    watchdogVersion: row.watchdogVersion,
    helperVersion: row.helperVersion,
    agentServerUrl: row.agentServerUrl,
    wanIp: row.wanIp,
    lanIp: row.lanIp,
    tags: row.tags,
    lastUser: row.lastUser ?? undefined,
    uptimeSeconds: row.uptimeSeconds ?? undefined,
    enrolledAt: row.enrolledAt ?? undefined,
    deviceRole: (row.deviceRole ?? undefined) as DeviceRole | undefined,
    isHeadless: row.isHeadless ?? undefined,
    pendingReboot: row.pendingReboot === true,
    serialNumber: row.serialNumber,
    linkGroupId: row.linkGroupId,
    linkGroupRole: linkRole(row.linkGroupRole),
  };
}
