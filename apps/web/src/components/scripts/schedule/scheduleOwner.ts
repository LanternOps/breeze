/**
 * Whose the ticked devices are, when no page showed all of them (#15666).
 *
 * `GET /devices/options?orgId=…&includeIds=…` answers only with devices of that
 * organization that are still managed, so an id that is missing from a complete
 * answer is one of another organization or a device that is gone. Which of the two
 * is not known, and is not claimed. The organization asked for is one that a ticked
 * device is known to have, never the one of the header.
 */
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { fetchWithAuth } from '@/stores/auth';
import type { ScheduleDevice } from './scheduleRules';

/** Ids in one request, so that its address stays short. */
const PORTION = 100;

export type DeviceOwnerRead =
  /** Every device has the same organization; site and name are filled in where they were not known. */
  | { status: 'ok'; devices: ScheduleDevice[] }
  /** The organizations are known, and they differ. */
  | { status: 'several' }
  /** A complete answer leaves out a device. */
  | { status: 'unavailable' }
  /** An answer did not come or cannot be used. Nothing is known then. */
  | { status: 'failed' };

type DeviceRow = { id?: unknown; orgId?: unknown; siteId?: unknown; hostname?: string | null; displayName?: string | null };

/** The API does not give this device to the person. */
class DeviceUnavailable extends Error {}

async function readFirstDevice(id: string): Promise<DeviceRow | null> {
  const response = await fetchWithAuth(`/devices/${encodeURIComponent(id)}`, { skipOrgIdInjection: true });
  if (response.status === 404 || response.status === 403) throw new DeviceUnavailable();
  if (!response.ok) throw new Error(`GET /devices/:id answered ${response.status}`);
  return response.json();
}

async function readJson(url: string): Promise<unknown> {
  // The header's organization must not narrow the answer.
  const response = await fetchWithAuth(url, { skipOrgIdInjection: true });
  if (!response.ok) throw new Error(`GET ${url.split('?')[0]} answered ${response.status}`);
  return response.json();
}

function completed(device: ScheduleDevice, orgId: string, row: DeviceRow): ScheduleDevice {
  const siteId = device.siteId ?? (typeof row.siteId === 'string' ? row.siteId : undefined);
  const named = device.name && device.name !== device.id;
  return {
    ...device,
    orgId,
    name: named ? device.name : deviceDisplayLabel(row.displayName, row.hostname, device.name),
    ...(siteId ? { siteId } : {}),
  };
}

export async function readDeviceOwner(devices: ScheduleDevice[]): Promise<DeviceOwnerRead> {
  const known = new Set(devices.map((device) => device.orgId).filter(Boolean));
  if (known.size > 1) return { status: 'several' };
  if (devices.every((device) => device.orgId)) return { status: 'ok', devices };

  try {
    const rows = new Map<string, DeviceRow>();
    let [orgId] = known;
    if (!orgId) {
      // Only its organization is taken: this answer also comes for a removed device,
      // so the list below is asked for it as for any other one.
      const row = await readFirstDevice(devices[0]!.id);
      if (typeof row?.orgId !== 'string' || !row.orgId) throw new Error('the device came without its organization');
      orgId = row.orgId;
    }

    const ids = [...new Set(devices.filter((device) => !device.orgId).map((device) => device.id))];
    const portions = Array.from({ length: Math.ceil(ids.length / PORTION) }, (_, i) => ids.slice(i * PORTION, (i + 1) * PORTION));
    // All of them have to answer: a failed one is not a missing device.
    const answers = await Promise.all(portions.map((portion) =>
      readJson(`/devices/options?${new URLSearchParams({ orgId: orgId!, limit: '1', includeIds: portion.join(',') })}`)));
    for (const answer of answers) {
      const data = (answer as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) throw new Error('the answer has no list of devices');
      for (const row of data as DeviceRow[]) if (typeof row?.id === 'string') rows.set(row.id, row);
    }

    if (ids.some((id) => !rows.has(id))) return { status: 'unavailable' };
    return {
      status: 'ok',
      devices: devices.map((device) => (device.orgId ? device : completed(device, orgId!, rows.get(device.id)!))),
    };
  } catch (err) {
    if (err instanceof DeviceUnavailable) return { status: 'unavailable' };
    console.warn('[scheduleOwner] could not read the organization of the devices', err);
    return { status: 'failed' };
  }
}
