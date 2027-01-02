/**
 * The devices a DR plan group names: the devices it recovers and the rebuild
 * host in its restoreConfig. Every writer of a group (routes/dr.ts and the
 * manage_dr_plan tool in aiToolsDR.ts) judges the whole set through this
 * module. Each writer keeps its own rule for which devices its caller may use
 * and passes it in as `mayUse`.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { devices } from '../db/schema';

export type DrGroupDeviceFields = { devices?: unknown; restoreConfig?: unknown };
export type DrNamedDevice = { id: string; siteId: string };
export type DrGroupDeviceDenial = 'outside_org' | 'site_access_denied';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The rebuild host a restoreConfig names, whatever its step type. In lower case, as device ids are read from the database. */
export function drRebuildHostId(restoreConfig: unknown): string | null {
  if (!restoreConfig || typeof restoreConfig !== 'object' || Array.isArray(restoreConfig)) return null;
  const host = (restoreConfig as Record<string, unknown>).rebuildHostDeviceId;
  return typeof host === 'string' && host ? host.toLowerCase() : null;
}

/**
 * A group's recovered devices as they are stored and run: each device once, in
 * lower case. An entry that is not text stays, for the caller's checks to refuse.
 */
export function drRecoveredDevices(devices: string[]): string[] {
  return [...new Set(devices.map((id) => (typeof id === 'string' ? id.toLowerCase() : id)))];
}

/** Every device id the group names, once, in lower case. */
export function drGroupDeviceIds(group: DrGroupDeviceFields): string[] {
  const recovered = Array.isArray(group.devices) ? drRecoveredDevices(group.devices).filter((id) => typeof id === 'string') : [];
  const host = drRebuildHostId(group.restoreConfig);
  return [...new Set(host ? [...recovered, host] : recovered)];
}

function devicesOfOrg(ids: string[], orgId: string): Promise<DrNamedDevice[]> {
  return db
    .select({ id: devices.id, siteId: devices.siteId })
    .from(devices)
    .where(and(inArray(devices.id, ids), eq(devices.orgId, orgId)));
}

/**
 * Judge the devices a caller asks to STORE on a group. All of them must be
 * devices of the plan's org: executions run in system context, where row
 * security does not apply. Pass only the fields the caller submitted.
 */
export async function proposedDrGroupDevicesDenial(
  group: DrGroupDeviceFields,
  orgId: string,
  mayUse: (device: DrNamedDevice) => boolean,
): Promise<DrGroupDeviceDenial | null> {
  if (Array.isArray(group.devices) && group.devices.some((id) => typeof id !== 'string')) return 'outside_org';
  const ids = drGroupDeviceIds(group);
  if (ids.length === 0) return null;
  if (ids.some((id) => !UUID_PATTERN.test(id))) return 'outside_org';
  const owned = await devicesOfOrg(ids, orgId);
  if (owned.length !== ids.length) return 'outside_org';
  return owned.every(mayUse) ? null : 'site_access_denied';
}

/**
 * Judge the devices the groups ALREADY name, before a write replaces or
 * removes them. An id with no device in the org does not count: it cannot be
 * a target, and a deleted device must not block maintenance of its group.
 */
export async function storedDrGroupDevicesDenial(
  groups: readonly DrGroupDeviceFields[],
  orgId: string,
  mayUse: (device: DrNamedDevice) => boolean,
): Promise<DrGroupDeviceDenial | null> {
  const ids = [...new Set(groups.flatMap(drGroupDeviceIds))].filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return null;
  return (await devicesOfOrg(ids, orgId)).every(mayUse) ? null : 'site_access_denied';
}
