/**
 * The Linked Profiles tab's rows for the shared device list (feature #13852
 * W5, #13866): each member of the device's link group, from
 * `GET /devices/:id/link-group`, as a static list row.
 *
 * The group endpoint returns a few fields per member, so a row carries those
 * and leaves every other field empty (null, or no tags); the tab offers only
 * the columns those fields fill. The member's site is not in the response, so
 * a row never borrows the current device's.
 */
import type { DeviceRow } from '../../lib/deviceList/types';

/** One member (boot profile, host server, or guest VM) of a link group. */
export interface LinkedProfile {
  deviceId: string;
  hostname: string;
  displayName: string | null;
  osType: string;
  osVersion: string;
  agentVersion: string;
  status: string;
  lastSeenAt: string | null;
  /** vm_host groups (#2308): 'host' | 'guest'. null for multiboot peers. */
  role?: string | null;
}

export interface LinkGroupSummary {
  id: string;
  orgId?: string;
  kind?: string;
  name: string | null;
}

/** vm_host (#2308): the host first, then guests, each in the API's order. */
export function orderedMembers(members: LinkedProfile[], kind: string | undefined): LinkedProfile[] {
  if (kind !== 'vm_host') return members;
  return [...members].sort((a, b) => (a.role === 'host' ? -1 : 0) - (b.role === 'host' ? -1 : 0));
}

export function linkedProfileRow(member: LinkedProfile, group: LinkGroupSummary): DeviceRow {
  return {
    rowId: `agent:${member.deviceId}`,
    id: member.deviceId,
    class: 'agent',
    orgId: group.orgId ?? '',
    orgName: '',
    siteId: null,
    siteName: null,
    agentId: null,
    hostname: member.hostname,
    displayName: member.displayName,
    status: member.status,
    os: member.osType || null,
    osVersion: member.osVersion || null,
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
    lastSeenAt: member.lastSeenAt,
    enrolledAt: null,
    agentVersion: member.agentVersion || null,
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
    linkGroupId: group.id,
    linkGroupRole: member.role ?? null,
  };
}
