import type { DeviceOption } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { MonitorActivityRow } from './MonitorActivityTab';
import type { SiteOrganization } from './useSiteOrganizations';

/**
 * A device a monitor covers, as a row of the shared device list: its name from
 * the monitor's answer, and from the device options what that answer leaves out.
 * What neither says stays empty; the list offers no column for it. Without
 * `facts` the server does not know it as a device in use: it was removed, or
 * is not available to this person.
 */
export function monitorDeviceRow(state: MonitorActivityRow, facts: DeviceOption | undefined, owner: SiteOrganization | undefined): DeviceRow {
  return {
    rowId: `agent:${state.deviceId}`,
    id: state.deviceId,
    class: 'agent',
    // Empty: not known whose device it is.
    orgId: owner?.orgId ?? '',
    orgName: owner?.orgName ?? '',
    siteId: facts?.siteId ?? null,
    siteName: facts?.siteName ?? null,
    agentId: null,
    hostname: facts?.hostname ?? state.deviceName,
    displayName: facts?.displayName ?? (facts ? null : state.deviceName),
    // The list offers no action of its own on a removed device, Start chat included.
    status: facts?.status ?? 'decommissioned',
    maintenanceUntil: facts?.maintenanceUntil ?? null,
    os: facts?.osType ?? null,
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
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
  };
}
