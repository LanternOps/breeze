// Column ids of the device list and how each one sorts on the server.
// DEVICE_LIST_COLUMN_IDS mirrors COLUMN_IDS in
// apps/web/src/components/devices/columnVisibility.ts (same order); a web test
// keeps the two equal.

import { deviceFactFamilyOfSort } from '../deviceFacts';
import { BASELINE_FACT_SORT_KEYS } from '../deviceFacts/baseline';
import { CIS_FACT_SORT_KEYS } from '../deviceFacts/cis';
import { ONEDRIVE_FACT_SORT_KEYS } from '../deviceFacts/onedrive';
import { TIME_FACT_SORT_KEYS } from '../deviceFacts/time';
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS } from './deviceListSecurityStatus';

export const DEVICE_LIST_COLUMN_IDS = [
  'hostname',
  'class',
  'type',
  'organization',
  'site',
  'os',
  'osVersion',
  'osBuild',
  'architecture',
  'role',
  'isHeadless',
  'status',
  'attention',
  'pendingReboot',
  'cpu',
  'ram',
  'power',
  'cpuModel',
  'cores',
  'ramTotal',
  'diskTotal',
  'diskUsage',
  'lastSeen',
  'agentVersion',
  'watchdogVersion',
  'helperVersion',
  'serverUrl',
  'wanIp',
  'lanIp',
  'tags',
  'lastUser',
  'uptime',
  'enrolled',
  'desktopAccess',
  'reliability',
  'hardwareHealth',
  'vpn',
  'serial',
  'productSku',
  'hardwareModel',
  'warranty',
  'assetTag',
  'location',
  'source',
] as const;

export type DeviceListColumnId = (typeof DEVICE_LIST_COLUMN_IDS)[number];

/**
 * The column labels: the Column chooser's, and the CSV header text (stable
 * English, not the translated table headers, so a file diffs and scripts the
 * same in every locale).
 */
export const DEVICE_LIST_COLUMN_LABELS: Readonly<Record<DeviceListColumnId, string>> = {
  hostname: 'Device',
  class: 'Class',
  type: 'Type',
  organization: 'Organization',
  site: 'Site',
  os: 'OS',
  osVersion: 'OS Version',
  osBuild: 'OS Build',
  architecture: 'Architecture',
  role: 'Role',
  isHeadless: 'Headless',
  status: 'Status',
  attention: 'Attention',
  pendingReboot: 'Pending Reboot',
  cpu: 'CPU %',
  ram: 'RAM %',
  power: 'Power',
  cpuModel: 'CPU Model',
  cores: 'Cores',
  ramTotal: 'RAM',
  diskTotal: 'Disk',
  diskUsage: 'Disk Usage',
  lastSeen: 'Last Seen',
  agentVersion: 'Agent Version',
  watchdogVersion: 'Watchdog Version',
  helperVersion: 'Assist version',
  serverUrl: 'Server',
  wanIp: 'WAN IP',
  lanIp: 'LAN IP',
  tags: 'Tags',
  lastUser: 'Last User',
  uptime: 'Uptime',
  enrolled: 'Enrolled',
  desktopAccess: 'Desktop Access',
  reliability: 'Reliability',
  hardwareHealth: 'Hardware',
  vpn: 'VPN',
  serial: 'Serial',
  productSku: 'Product Number',
  hardwareModel: 'Model',
  warranty: 'Warranty Ends',
  assetTag: 'Asset Tag',
  location: 'Location',
  source: 'Source',
};

/**
 * CSV header text where it differs from the label: a numeric cell is a bare
 * number (MB, GB, seconds, percent), so its unit goes in the header.
 */
export const DEVICE_LIST_EXPORT_HEADER_OVERRIDES: Readonly<Partial<Record<DeviceListColumnId, string>>> = {
  ramTotal: 'RAM (MB)',
  diskTotal: 'Disk (GB)',
  uptime: 'Uptime (s)',
  power: 'Power (%)',
};

/** A column's CSV header text. */
export function deviceListExportHeader(column: DeviceListColumnId): string {
  return DEVICE_LIST_EXPORT_HEADER_OVERRIDES[column] ?? DEVICE_LIST_COLUMN_LABELS[column];
}

/** Columns the server cannot order by today. */
type LostSortColumnId = 'attention' | 'diskUsage' | 'vpn';

/** Every sortable column sorts by a key with its own id. */
export type DeviceListColumnSortKey = Exclude<DeviceListColumnId, LostSortColumnId>;

export const DEVICE_LIST_SORT: Record<
  DeviceListColumnId,
  { key: DeviceListColumnSortKey } | { lostSort: string }
> = {
  hostname: { key: 'hostname' },
  class: { key: 'class' },
  type: { key: 'type' },
  organization: { key: 'organization' },
  site: { key: 'site' },
  os: { key: 'os' },
  osVersion: { key: 'osVersion' },
  osBuild: { key: 'osBuild' },
  architecture: { key: 'architecture' },
  role: { key: 'role' },
  isHeadless: { key: 'isHeadless' },
  status: { key: 'status' },
  attention: { lostSort: 'Not sortable today: the counts arrive per page from a separate endpoint, outside the list row.' },
  pendingReboot: { key: 'pendingReboot' },
  cpu: { key: 'cpu' },
  ram: { key: 'ram' },
  power: { key: 'power' },
  cpuModel: { key: 'cpuModel' },
  cores: { key: 'cores' },
  ramTotal: { key: 'ramTotal' },
  diskTotal: { key: 'diskTotal' },
  diskUsage: { lostSort: "Its value depends on the browser's volume-scope setting and the disk display rules in diskUsage.tsx; a server key needs that rule on the server first." },
  lastSeen: { key: 'lastSeen' },
  agentVersion: { key: 'agentVersion' },
  watchdogVersion: { key: 'watchdogVersion' },
  helperVersion: { key: 'helperVersion' },
  serverUrl: { key: 'serverUrl' },
  wanIp: { key: 'wanIp' },
  lanIp: { key: 'lanIp' },
  tags: { key: 'tags' },
  lastUser: { key: 'lastUser' },
  uptime: { key: 'uptime' },
  enrolled: { key: 'enrolled' },
  desktopAccess: { key: 'desktopAccess' },
  reliability: { key: 'reliability' },
  hardwareHealth: { key: 'hardwareHealth' },
  vpn: { lostSort: 'Sorts by a provider label the browser derives from the active-VPN list; there is no stored value to order by.' },
  serial: { key: 'serial' },
  productSku: { key: 'productSku' },
  hardwareModel: { key: 'hardwareModel' },
  warranty: { key: 'warranty' },
  assetTag: { key: 'assetTag' },
  location: { key: 'location' },
  source: { key: 'source' },
};

export const DEVICE_LIST_SORT_KEYS: readonly DeviceListColumnSortKey[] = DEVICE_LIST_COLUMN_IDS.filter(
  (id): id is DeviceListColumnSortKey => 'key' in DEVICE_LIST_SORT[id],
);

/**
 * Sort keys a projection (`software`, `patch`, `quarantine`) adds when the request includes
 * it (`include: [{ name: 'software', ... }]`); the API answers 400 for one whose
 * projection is not included. Not column ids: the column belongs to the page
 * that mounts the projection.
 */
export const DEVICE_LIST_PROJECTION_SORT_KEYS = [
  'software.app.version',
  'patch.attention',
  'patch.pending',
  'patch.critical',
  'patch.failed',
  'patch.approved',
  'patch.awaitingApproval',
  'patch.os',
  'patch.thirdParty',
  'patch.staleImages',
  'patch.lastActivity',
  'patch.lastInstalledAt',
  'patch.lastScannedAt',
  'quarantine.at',
  'managementPosture.status',
  'managementPosture.version',
  'managementPosture.scannedAt',
  ...ONEDRIVE_FACT_SORT_KEYS,
  'fleetFinding.lastSeenAt',
  'fleetFinding.firstSeenAt',
  'fleetFinding.sourceKind',
  ...DEVICE_LIST_SECURITY_STATUS_SORT_KEYS,
  'oemUpdate.state',
  'oemUpdate.lane',
  'oemUpdate.lastAttemptAt',
  'oemUpdate.lastSuccessAt',
  ...TIME_FACT_SORT_KEYS,
  ...BASELINE_FACT_SORT_KEYS,
  ...CIS_FACT_SORT_KEYS,
] as const;
export type DeviceListProjectionSortKey = (typeof DEVICE_LIST_PROJECTION_SORT_KEYS)[number];

export type DeviceListSortKey = DeviceListColumnSortKey | DeviceListProjectionSortKey | `custom.${string}`;

// Same pattern as CUSTOM_FIELD_KEY_PATTERN in
// apps/api/src/services/filterFieldCatalog.ts; keep the two in step.
const CUSTOM_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

const COLUMN_SORT_KEY_SET: ReadonlySet<string> = new Set([...DEVICE_LIST_SORT_KEYS, ...DEVICE_LIST_PROJECTION_SORT_KEYS]);

export function isDeviceListSortKey(key: string): key is DeviceListSortKey {
  if (COLUMN_SORT_KEY_SET.has(key)) return true;
  return key.startsWith('custom.') && CUSTOM_FIELD_KEY_PATTERN.test(key.slice('custom.'.length));
}

/**
 * Column keys only asset rows have (network and manual): the Type, Asset tag,
 * Location and Source columns draw a dash on an agent row, and an agent page
 * refuses to order by them.
 */
const ASSET_ONLY_SORT_KEYS = ['type', 'assetTag', 'location', 'source'] as const;

/** The column sort keys a page of agent devices accepts. `buildAgentSort` in the API is typed by it. */
export type DeviceListAgentSortKey = Exclude<DeviceListColumnSortKey, (typeof ASSET_ONLY_SORT_KEYS)[number]>;

const isAgentSortKey = (key: DeviceListColumnSortKey): key is DeviceListAgentSortKey =>
  !(ASSET_ONLY_SORT_KEYS as readonly string[]).includes(key);

/**
 * The column sort keys each class accepts (`POST /devices/query`): agents
 * every column key but the asset-only ones; each asset class its own few keys;
 * class `all` only the projection common to the three (name, class,
 * organization, site, status, last seen, IP). The API's agent sort map is typed
 * by `DeviceListAgentSortKey`; the network, manual and all lists mirror
 * `classes.ts` in the API, and its test keeps them equal.
 */
export const DEVICE_LIST_CLASS_SORT_KEYS: Readonly<{
  agent: readonly DeviceListAgentSortKey[];
  all: readonly DeviceListColumnSortKey[];
  network: readonly DeviceListColumnSortKey[];
  manual: readonly DeviceListColumnSortKey[];
}> = {
  agent: DEVICE_LIST_SORT_KEYS.filter(isAgentSortKey),
  all: ['hostname', 'class', 'organization', 'site', 'status', 'lastSeen', 'lanIp'],
  network: ['hostname', 'class', 'organization', 'site', 'status', 'lastSeen', 'lanIp', 'type', 'source', 'enrolled', 'tags'],
  manual: [
    'hostname', 'class', 'organization', 'site', 'status', 'lastSeen', 'lanIp',
    'type', 'enrolled', 'tags', 'serial', 'assetTag', 'location',
  ],
};

const AGENT_COLUMN_SORT_KEYS: ReadonlySet<string> = new Set(DEVICE_LIST_CLASS_SORT_KEYS.agent);

/**
 * Whether a page of `cls` rows can be ordered by `key`. Agents also take
 * `custom.<key>` and projection keys (the API refuses a projection key whose
 * projection the request does not include). With `factSorts`, class `all` also
 * takes the sort keys of the device fact families; network and manual rows have
 * no such value and come last.
 */
export function deviceListSortKeyAllowed(
  cls: 'agent' | 'network' | 'manual' | 'all',
  key: string,
  opts?: { factSorts?: boolean },
): boolean {
  if (cls === 'agent') {
    if (!isDeviceListSortKey(key)) return false;
    return !(DEVICE_LIST_SORT_KEYS as readonly string[]).includes(key) || AGENT_COLUMN_SORT_KEYS.has(key);
  }
  if (cls === 'all' && opts?.factSorts && deviceFactFamilyOfSort(key) !== undefined) return true;
  return (DEVICE_LIST_CLASS_SORT_KEYS[cls] as readonly string[]).includes(key);
}
