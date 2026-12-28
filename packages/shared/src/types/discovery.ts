// ============================================
// Network Discovery Types
// ============================================

export type DiscoveredAssetType =
  | 'workstation' | 'server' | 'printer' | 'router' | 'switch'
  | 'firewall' | 'access_point' | 'phone' | 'iot' | 'camera' | 'nas'
  // website/service (#5213 W03): an IP-less manual asset whose identity is a URL.
  | 'website' | 'service' | 'unknown';

export type DiscoveredAssetStatus = 'new' | 'identified' | 'managed' | 'ignored' | 'offline';

export type DiscoveryJobStatus = 'scheduled' | 'running' | 'completed' | 'failed' | 'cancelled';

export type DiscoveryMethod = 'arp' | 'ping' | 'port_scan' | 'snmp' | 'wmi' | 'ssh' | 'mdns' | 'netbios';

export type DiscoverySchedule =
  | { type: 'manual' }
  | { type: 'cron'; cron: string; timezone?: string }
  | { type: 'interval'; intervalMinutes: number };

export interface DiscoveryProfile {
  id: string;
  orgId: string;
  siteId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  subnets: string[];
  excludeIps: string[];
  methods: DiscoveryMethod[];
  schedule: DiscoverySchedule | null;
  deepScan: boolean;
  resolveHostnames: boolean;
  /** #7969: devices.id of the pinned scan agent; null = automatic selection. */
  pinnedDeviceId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveryJob {
  id: string;
  orgId: string;
  profileId: string;
  profileName?: string | null;
  agentId: string | null;
  status: DiscoveryJobStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  hostsScanned: number | null;
  hostsDiscovered: number | null;
  newAssets: number | null;
  errors: unknown | null;
  createdAt: string;
}

/** One open port of a scan answer, as stored in `discovered_assets.open_ports`. `findWebPages` reads it. */
export interface DiscoveredOpenPort {
  port: number;
  protocol?: string;
  service?: string;
  /** Absent: not checked, or it could not be asked. Null: checked, none answered. No `tls` on https: no verdict on the certificate. */
  web?: { scheme: 'http' | 'https'; tls?: 'trusted' | 'untrusted'; checkedAt: string } | null;
}

export interface DiscoveredAsset {
  id: string;
  orgId: string;
  assetType: DiscoveredAssetType;
  status: DiscoveredAssetStatus;
  hostname: string | null;
  ipAddress: string | null;
  macAddress: string | null;
  manufacturer: string | null;
  model: string | null;
  /** Null: the ports were not scanned. */
  openPorts: DiscoveredOpenPort[] | null;
  linkedDeviceId: string | null;
  firstSeenAt: string;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NetworkTopologyNode {
  id: string;
  type: DiscoveredAssetType;
  label: string;
  status: DiscoveredAssetStatus;
  ipAddress: string | null;
  macAddress: string | null;
}

export interface NetworkTopologyEdge {
  id: string;
  sourceId: string;
  targetId: string;
  sourceType: string;
  targetType: string;
  connectionType: string;
  bandwidth: number | null;
  latency: number | null;
}

// ============================================
// Network Baseline Types
// ============================================

export const NETWORK_EVENT_TYPES = [
  'new_device', 'device_disappeared', 'device_changed', 'rogue_device'
] as const;

export type NetworkEventType = typeof NETWORK_EVENT_TYPES[number];

export interface NetworkBaselineScanSchedule {
  enabled: boolean;
  intervalHours: number;
  nextScanAt: string;
}

export interface NetworkBaselineAlertSettings {
  newDevice: boolean;
  disappeared: boolean;
  changed: boolean;
  rogueDevice: boolean;
}
