import type { Device } from '../../services/api';
import { osLabel } from '../../lib/osLabel';

/**
 * The filters as the server counts them: "Offline" is the status offline and
 * nothing else, the same devices that Systems counts as offline. The status
 * says maintenance only until the device's next heartbeat writes `online`.
 */
export type DeviceStatusFilter = 'all' | 'online' | 'offline';

/** Offline-first: the machines that need attention sort to the top. */
function weight(status: Device['status']): number {
  if (status === 'offline') return 0;
  return status === 'online' ? 2 : 1;
}

/**
 * The order of a list that came whole. A list that comes in pages stays in the
 * server's order, or rows would jump as more of them arrive.
 */
export function orderDevices(devices: Device[]): Device[] {
  return [...devices].sort(
    (a, b) => weight(a.status) - weight(b.status) || a.name.localeCompare(b.name)
  );
}

/**
 * Row meta line for the device list: `org · site`, falling back to the OS
 * label when neither is known for this device (#5104). A five-org MSP
 * tenant needs org·site to tell devices apart; a single-org tenant, or a
 * device whose org/site lookup happened to miss, still gets SOME
 * identifying text on the row instead of a blank line.
 */
export function deviceRowMeta(
  device: Pick<Device, 'organizationName' | 'siteName' | 'os'>
): string {
  const identifiers = [device.organizationName, device.siteName].filter(Boolean);
  if (identifiers.length > 0) return identifiers.join(' · ');
  return device.os ? osLabel(device.os) : '—';
}

/** A chip with its number, or without one that the server has not given. */
export function chipLabel(word: string, count: number | null): string {
  return count === null ? word : `${word} ${count}`;
}

/** How many of how many the list shows. */
export function shownOfTotal(shown: number, total: number | null, hasMore: boolean): string {
  if (total === null) return hasMore ? `Showing ${shown} devices, there are more` : `Showing ${shown} devices`;
  // A device can appear between two pages, so the total may lag behind.
  const all = Math.max(total, shown);
  return `Showing ${shown} of ${all} ${all === 1 ? 'device' : 'devices'}`;
}

/** The sentence of a list that the server says is empty. */
export function emptyListText(query: string, status: DeviceStatusFilter): string {
  const what = status === 'all' ? 'devices' : `${status} devices`;
  const searched = query.trim();
  if (searched) return `No ${what} with "${searched}" in their name.`;
  return status === 'all' ? 'No devices to show.' : `No ${what}.`;
}
