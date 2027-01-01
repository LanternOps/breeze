import type { DeviceRowClass } from '@breeze/shared';

const STATUSES: ReadonlySet<string> = new Set([
  'online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending', 'unknown',
]);

/** What a scan or a check says of a network asset: it has no agent that is online. */
const ASSET_STATUS_KEYS: Readonly<Record<string, string>> = {
  online: 'devices:networkDeviceDetailPage.reachability.state.responding',
  offline: 'devices:networkDeviceDetailPage.reachability.state.notResponding',
  unknown: 'devices:networkDeviceDetailPage.reachability.state.unverified',
};

/**
 * The text key of a row's status, in the table and on the card: a network asset
 * has the words of its own page and of Discovery. Undefined for a status this
 * client does not know; the caller then shows it as it came.
 */
export function deviceStatusKey(rowClass: DeviceRowClass, status: string): string | undefined {
  const ofAsset = rowClass === 'network' ? ASSET_STATUS_KEYS[status] : undefined;
  return ofAsset ?? (STATUSES.has(status) ? `devices:deviceList.statuses.full.${status}` : undefined);
}
