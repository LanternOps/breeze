import type { DeviceOption } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { MonitorActivityRow } from './MonitorActivityTab';

/**
 * A device a monitor covers, as a row of the shared device list: its name from
 * the monitor's answer, and from the device options what that answer leaves out.
 * What neither says stays empty; the list offers no column for it.
 */
export function monitorDeviceRow(state: MonitorActivityRow, facts: DeviceOption | undefined, orgId: string | null): DeviceRow {
  return {
    rowId: `agent:${state.deviceId}`,
    id: state.deviceId,
    class: 'agent',
    // Empty: a monitor for every organization does not say whose device it is.
    orgId: orgId ?? '',
    orgName: '',
    siteId: facts?.siteId ?? null,
    siteName: facts?.siteName ?? null,
    agentId: null,
    hostname: facts?.hostname ?? state.deviceName,
    displayName: facts?.displayName ?? (facts ? null : state.deviceName),
    status: facts?.status ?? 'unknown',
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
