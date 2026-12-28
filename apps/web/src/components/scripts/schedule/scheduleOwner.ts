/**
 * Whose the ticked devices are, when no page showed all of them (#15666).
 *
 * `GET /devices/options?orgId=…&includeIds=…` answers only with devices of that
 * organization, so an id that is missing from a complete answer is taken as one
 * of another. (It also leaves out a device that was removed meanwhile; nothing is
 * scheduled then either.) The organization asked for is one that a ticked device
 * is known to have, never the one of the header.
 */
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { fetchWithAuth } from '@/stores/auth';
import type { ScheduleDevice } from './scheduleRules';

/** Ids in one request, so that its address stays short. */
const PORTION = 100;

export type DeviceOwnerRead =
  /** Every device has the same organization; site and name are filled in where they were not known. */
  | { status: 'ok'; devices: ScheduleDevice[] }
  | { status: 'several' }
  /** An answer did not come or cannot be used. Nothing is known then. */
  | { status: 'failed' };

type DeviceRow = { id?: unknown; orgId?: unknown; siteId?: unknown; hostname?: string | null; displayName?: string | null };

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
      const first = devices[0]!;
      const row = await readJson(`/devices/${encodeURIComponent(first.id)}`) as DeviceRow | null;
      if (typeof row?.orgId !== 'string' || !row.orgId) throw new Error('the device came without its organization');
      orgId = row.orgId;
      rows.set(first.id, row);
    }

    const ids = [...new Set(devices.filter((device) => !device.orgId && !rows.has(device.id)).map((device) => device.id))];
    const portions = Array.from({ length: Math.ceil(ids.length / PORTION) }, (_, i) => ids.slice(i * PORTION, (i + 1) * PORTION));
    // All of them have to answer: a failed one is not a missing device.
    const answers = await Promise.all(portions.map((portion) =>
      readJson(`/devices/options?${new URLSearchParams({ orgId: orgId!, limit: '1', includeIds: portion.join(',') })}`)));
    for (const answer of answers) {
      const data = (answer as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) throw new Error('the answer has no list of devices');
      for (const row of data as DeviceRow[]) if (typeof row?.id === 'string') rows.set(row.id, row);
    }

    if (ids.some((id) => !rows.has(id))) return { status: 'several' };
    return {
      status: 'ok',
      devices: devices.map((device) => (device.orgId ? device : completed(device, orgId!, rows.get(device.id)!))),
    };
  } catch (err) {
    console.warn('[scheduleOwner] could not read the organization of the devices', err);
    return { status: 'failed' };
  }
}
