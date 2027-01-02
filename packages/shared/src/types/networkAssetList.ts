// The rows and answers of the network asset list, shared by Discovery,
// Monitoring and Printers: `GET /network/assets` and `/network/assets/summary`.
// The request is in `validators/networkAssetList.ts`.

import type { WebPages } from '../utils/networkPorts';
import type { PrinterFleetRow } from './networkPrinters';

export const NETWORK_ASSET_APPROVALS = ['pending', 'approved', 'dismissed'] as const;
export type NetworkAssetApproval = (typeof NETWORK_ASSET_APPROVALS)[number];

export const NETWORK_ASSET_MONITORING = ['active', 'paused', 'none'] as const;
export type NetworkAssetMonitoring = (typeof NETWORK_ASSET_MONITORING)[number];

/** What needs a look comes first. This is also the sort order of Collection. */
export const SNMP_COLLECTION_STATES = [
  'failing', 'no_agent', 'no_template', 'partial', 'never_polled', 'paused', 'collecting', 'not_configured',
] as const;
export type SnmpCollectionState = (typeof SNMP_COLLECTION_STATES)[number];

/** The values of the database enum `discovered_asset_type`, in its order. */
export const NETWORK_ASSET_TYPES = [
  'workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas',
  'unknown', 'website', 'service',
] as const;
export type NetworkAssetType = (typeof NETWORK_ASSET_TYPES)[number];

export interface NetworkAssetReachability {
  state: 'responding' | 'not_responding' | 'unverified';
  source: 'network_check' | 'probe' | 'scan' | 'unifi' | 'snmp' | null;
  observedAt: string | null;
  lastKnown?: { state: 'responding' | 'not_responding'; source: string; observedAt: string } | null;
}

/** What only the asset read knows. The printers answer does not carry it. */
export interface NetworkAssetFacts {
  label: string | null;
  hostname: string | null;
  macAddress: string | null;
  nicVendor: string | null;
  type: NetworkAssetType;
  approvalStatus: NetworkAssetApproval;
  linkedDevice: { id: string; name: string } | null;
  /** The discovery profile of the last scan that found the asset. */
  profile: { id: string; name: string } | null;
  tags: string[];
  /** `findWebPages` of the stored open ports. */
  webPages: WebPages;
  firstSeenAt: string;
  lastSeenAt: string | null;
  reachability: NetworkAssetReachability | null;
  monitoring: NetworkAssetMonitoring;
  collection: SnmpCollectionState;
  snmp: { version: string | null; intervalSeconds: number | null; lastPolledAt: string | null; isActive: boolean } | null;
  /** Retired checks count in neither number. */
  checks: { total: number; active: number };
}

export type NetworkAssetPrinterFacts = Pick<
  PrinterFleetRow,
  'serialNumber' | 'state' | 'stateReason' | 'lastPolledAt' | 'lifeCount' | 'pages30d' | 'pages30dPartial' | 'errors' | 'supplies' | 'webPages'
>;

export interface NetworkAssetListRow {
  id: string;
  /** The label, else the host name, else the address, else the id. */
  name: string;
  orgId: string;
  orgName: string;
  siteId: string;
  siteName: string | null;
  ipAddress: string | null;
  manufacturer: string | null;
  /** Never an SNMP object id (`maskOidShapedModel`). */
  model: string | null;
  /** Null on Printers. */
  facts: NetworkAssetFacts | null;
  printer?: NetworkAssetPrinterFacts;
}

export interface NetworkAssetListAnswer {
  data: NetworkAssetListRow[];
  page: number;
  limit: number;
  /** Null when the request said `includeTotal=false`. */
  total: number | null;
}

export interface NetworkAssetSummary {
  total: number;
  approval: Record<NetworkAssetApproval, number>;
  pendingByType: Array<{ type: NetworkAssetType; count: number }>;
  /** `configured` is active plus paused; `attention` counts `SNMP_ATTENTION_STATES`. */
  monitoring: { configured: number; active: number; paused: number; attention: number };
  /** The sites that hold assets the caller sees. */
  sites: Array<{ id: string; orgId: string; name: string; orgName: string }>;
  profiles: Array<{ id: string; orgId: string; name: string; count: number }>;
  /** The scanned ranges, once for each organization. */
  networks: Array<{ cidr: string; orgId: string; orgName: string }>;
}

export interface NetworkAssetSummaryAnswer {
  data: NetworkAssetSummary;
}
