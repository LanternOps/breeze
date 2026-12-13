// Column ids of the device list and how each one sorts on the server.
// DEVICE_LIST_COLUMN_IDS mirrors COLUMN_IDS in
// apps/web/src/components/devices/columnVisibility.ts (same order); a web test
// keeps the two equal.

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
 * Sort keys a projection (`software`, `patch`) adds when the request includes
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
