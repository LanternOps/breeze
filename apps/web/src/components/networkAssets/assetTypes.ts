// The types, labels and mappers of a discovered network asset, for every page
// that shows one. `components/discovery/DiscoveredAssetList.tsx` exports them
// again for the files that still import them from there.
import { findWebPages, type WebPages } from '@breeze/shared';
// A type import only: that file imports `DiscoveredAssetList`, which imports this one.
import type { AssetDetail, AssetReachability } from '../discovery/AssetDetailModal';
import {
  parseDiscoveredAssetLinkSource,
  parseDiscoveredAssetTypeSource,
  type DiscoveredAssetLinkSource,
  type DiscoveredAssetTypeSource,
} from '../discovery/networkTypes';
import { normalizeOsFingerprint } from '../discovery/osFingerprint';

export type DiscoveredAssetApprovalStatus = 'pending' | 'approved' | 'dismissed';
export type DiscoveredAssetType =
  | 'workstation'
  | 'server'
  | 'printer'
  | 'router'
  | 'switch'
  | 'firewall'
  | 'access_point'
  | 'phone'
  | 'iot'
  | 'camera'
  | 'nas'
  // website/service (#5213 W03): an IP-less manual asset whose identity is a URL.
  | 'website'
  | 'service'
  | 'unknown';

export type OpenPortEntry = { port: number; service: string };

export type DiscoveredAsset = {
  id: string;
  ip: string;
  mac: string;
  hostname: string;
  label?: string | null;
  type: DiscoveredAssetType;
  approvalStatus: DiscoveredAssetApprovalStatus;
  isOnline: boolean;
  manufacturer: string;
  lastSeen?: string;
  reachability?: AssetReachability | null;
  openPorts?: OpenPortEntry[];
  webPages?: WebPages;
  osFingerprint?: string;
  snmpData?: Record<string, string>;
  responseTimeMs?: number | null;
  linkedDeviceId?: string | null;
  linkSource?: DiscoveredAssetLinkSource | null;
  typeSource?: DiscoveredAssetTypeSource | null;
  detectedType?: DiscoveredAssetType | null;
  linkedDeviceName?: string;
  monitoringEnabled?: boolean;
  discoveryMethods?: string[];
  notes?: string | null;
  tags?: string[];
  profileId?: string | null;
  profileName?: string | null;
  profileSubnets?: string[] | null;
};

export type ApiDiscoveryAsset = {
  id: string;
  assetType?: string;
  approvalStatus?: DiscoveredAssetApprovalStatus;
  isOnline?: boolean;
  hostname?: string | null;
  label?: string | null;
  ipAddress?: string | null;
  macAddress?: string | null;
  manufacturer?: string | null;
  openPorts?: Array<{ port: number; service: string } | number> | null;
  osFingerprint?: string | null;
  snmpData?: Record<string, string> | null;
  responseTimeMs?: number | null;
  linkedDeviceId?: string | null;
  linkSource?: DiscoveredAssetLinkSource | null;
  typeSource?: DiscoveredAssetTypeSource | null;
  detectedAssetType?: string | null;
  linkedDeviceName?: string | null;
  monitoringEnabled?: boolean;
  discoveryMethods?: string[] | null;
  profileId?: string | null;
  profileName?: string | null;
  profileSubnets?: string[] | null;
  notes?: string | null;
  tags?: string[] | null;
  lastSeenAt?: string | null;
  reachability?: AssetReachability | null;
  createdAt?: string;
  updatedAt?: string;
};

// `color` is the badge treatment (light-only `*-700` text on a `*-500/20`
// fill — fine for a bordered pill, illegible for a filled tile in dark mode).
// `tile` is the same hue tuned for a filled icon tile: a softer fill plus a
// text color with its own dark-theme step, so callers never have to parse or
// re-derive one from the other.
export const typeConfig: Record<DiscoveredAssetType, { labelKey: string; color: string; tile: string }> = {
  workstation: { labelKey: 'discovery:assetTypes.workstation', color: 'bg-indigo-500/20 text-indigo-700 border-indigo-500/40', tile: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30' },
  server: { labelKey: 'discovery:assetTypes.server', color: 'bg-blue-500/20 text-blue-700 border-blue-500/40', tile: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30' },
  printer: { labelKey: 'discovery:assetTypes.printer', color: 'bg-orange-500/20 text-orange-700 border-orange-500/40', tile: 'bg-orange-500/15 text-orange-600 dark:text-orange-400 border-orange-500/30' },
  router: { labelKey: 'discovery:assetTypes.router', color: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/40', tile: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' },
  switch: { labelKey: 'discovery:assetTypes.switch', color: 'bg-cyan-500/20 text-cyan-700 border-cyan-500/40', tile: 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30' },
  firewall: { labelKey: 'discovery:assetTypes.firewall', color: 'bg-red-500/20 text-red-700 border-red-500/40', tile: 'bg-red-500/15 text-red-600 dark:text-red-400 border-red-500/30' },
  access_point: { labelKey: 'discovery:assetTypes.accessPoint', color: 'bg-teal-500/20 text-teal-700 border-teal-500/40', tile: 'bg-teal-500/15 text-teal-600 dark:text-teal-400 border-teal-500/30' },
  phone: { labelKey: 'discovery:assetTypes.phone', color: 'bg-violet-500/20 text-violet-700 border-violet-500/40', tile: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30' },
  iot: { labelKey: 'discovery:assetTypes.iot', color: 'bg-amber-500/20 text-amber-700 border-amber-500/40', tile: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30' },
  camera: { labelKey: 'discovery:assetTypes.camera', color: 'bg-pink-500/20 text-pink-700 border-pink-500/40', tile: 'bg-pink-500/15 text-pink-600 dark:text-pink-400 border-pink-500/30' },
  nas: { labelKey: 'discovery:assetTypes.nas', color: 'bg-sky-500/20 text-sky-700 border-sky-500/40', tile: 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30' },
  website: { labelKey: 'discovery:assetTypes.website', color: 'bg-lime-500/20 text-lime-700 border-lime-500/40', tile: 'bg-lime-500/15 text-lime-600 dark:text-lime-400 border-lime-500/30' },
  service: { labelKey: 'discovery:assetTypes.service', color: 'bg-fuchsia-500/20 text-fuchsia-700 border-fuchsia-500/40', tile: 'bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400 border-fuchsia-500/30' },
  unknown: { labelKey: 'discovery:assetTypes.unknown', color: 'bg-muted text-muted-foreground border-muted', tile: 'bg-muted text-muted-foreground border-muted' }
};

export const approvalStatusConfig: Record<DiscoveredAssetApprovalStatus, { labelKey: string; color: string }> = {
  pending:   { labelKey: 'discovery:approvalStatus.pending',   color: 'bg-amber-500/20 text-amber-700 border-amber-500/40' },
  approved:  { labelKey: 'discovery:approvalStatus.approved',  color: 'bg-success/15 text-success border-success/30' },
  dismissed: { labelKey: 'discovery:approvalStatus.dismissed', color: 'bg-muted text-muted-foreground border-muted' }
};

const assetTypeMap: Record<string, DiscoveredAssetType> = {
  workstation: 'workstation',
  server: 'server',
  printer: 'printer',
  router: 'router',
  switch: 'switch',
  firewall: 'firewall',
  access_point: 'access_point',
  phone: 'phone',
  iot: 'iot',
  camera: 'camera',
  nas: 'nas',
  website: 'website',
  service: 'service',
  unknown: 'unknown'
};

/** The column is untyped jsonb: an entry that is not a port is left out, as `findWebPages` does. */
function normalizeOpenPorts(raw: unknown): OpenPortEntry[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).flatMap((entry) => {
    const { port, service } = (typeof entry === 'number' ? { port: entry } : entry ?? {}) as { port?: unknown; service?: unknown };
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return [];
    return [{ port, service: typeof service === 'string' ? service : '' }];
  });
}

export function mapAsset(asset: ApiDiscoveryAsset): DiscoveredAsset {
  return {
    id: asset.id,
    ip: asset.ipAddress ?? '—',
    mac: asset.macAddress ?? '—',
    hostname: asset.hostname ?? '',
    label: asset.label ?? null,
    type: assetTypeMap[(asset.assetType ?? 'unknown').toLowerCase()] ?? 'unknown',
    approvalStatus: asset.approvalStatus ?? 'pending',
    isOnline: asset.isOnline ?? false,
    manufacturer: asset.manufacturer ?? '—',
    reachability: asset.reachability,
    // Only a sighting: the time the record was changed or made is not one.
    lastSeen: asset.lastSeenAt ?? undefined,
    openPorts: normalizeOpenPorts(asset.openPorts),
    webPages: findWebPages(asset.openPorts),
    osFingerprint: normalizeOsFingerprint(asset.osFingerprint) ?? undefined,
    snmpData: asset.snmpData ?? undefined,
    responseTimeMs: asset.responseTimeMs ?? null,
    linkedDeviceId: asset.linkedDeviceId,
    linkSource: parseDiscoveredAssetLinkSource(asset.linkSource),
    // Legacy assets without provenance (or an invalid value) read as 'auto',
    // which hides the "Reset to auto-detected" control.
    typeSource: parseDiscoveredAssetTypeSource(asset.typeSource),
    detectedType: asset.detectedAssetType
      ? (assetTypeMap[asset.detectedAssetType.toLowerCase()] ?? 'unknown')
      : null,
    linkedDeviceName: asset.linkedDeviceName ?? undefined,
    monitoringEnabled: asset.monitoringEnabled ?? false,
    discoveryMethods: asset.discoveryMethods ?? undefined,
    notes: asset.notes ?? null,
    tags: asset.tags ?? undefined,
    profileId: asset.profileId ?? null,
    profileName: asset.profileName ?? null,
    profileSubnets: asset.profileSubnets ?? null
  };
}

export function toDetail(asset: DiscoveredAsset): AssetDetail {
  return {
    ...asset,
    openPorts: asset.openPorts ?? [],
    osFingerprint: normalizeOsFingerprint(asset.osFingerprint) ?? '—',
    snmpData: asset.snmpData ?? {},
    linkedDeviceId: asset.linkedDeviceId ?? undefined
  };
}
