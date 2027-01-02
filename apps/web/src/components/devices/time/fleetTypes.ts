import type { TimeSyncHealth } from '@breeze/shared';
import type { DeviceTimeStatusView } from './types';
export interface FleetTimeRow {
  deviceId: string;
  hostname: string;
  /** The name the MSP gave the device; null when it has none. */
  displayName: string | null;
  /** `devices.status`; a removed device is `decommissioned`. */
  status: string;
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
  view: DeviceTimeStatusView;
}
export interface FleetTimeDomain {
  orgId: string;
  domainDns: string;
  pdcEnrolled: boolean;
  pdcExpected: boolean;
  pdc: FleetTimeRow | null;
}
export interface FleetTimeResult {
  data: FleetTimeRow[];
  total: number;
  page: number;
  limit: number;
  domains: FleetTimeDomain[];
}
/** One domain of the report, with its numbers over all of its devices. */
export interface FleetTimeDomainSummary extends Omit<FleetTimeDomain, 'domainDns'> {
  orgName: string;
  /** Null: the devices of this organization that report no domain. */
  domainDns: string | null;
  devices: number;
  health: Record<TimeSyncHealth, number>;
}
export interface FleetTimeDomainsResult {
  data: FleetTimeDomainSummary[];
  total: number;
  page: number;
  limit: number;
}
