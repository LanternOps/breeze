import { and, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devicePatches, devices } from '../db/schema';

const hasPatchScan = (): SQL =>
  sql`exists (select 1 from ${devicePatches} dp where dp.device_id = ${devices.id} and dp.org_id = ${devices.orgId})`;

/**
 * The devices, of the ones given, that ever sent a patch scan: they have a
 * `device_patches` row, installed or outstanding, from any source. A device
 * without one was not measured; it is neither compliant nor missing patches.
 *
 * `projections/patch.ts` (the device list) applies the same rule in SQL.
 */
export async function loadPatchScannedDevices(deviceIds: readonly string[]): Promise<Set<string>> {
  if (deviceIds.length === 0) return new Set();
  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(inArray(devices.id, [...deviceIds]), hasPatchScan()));
  return new Set(rows.map((row) => row.id));
}

/** How many of the devices that match ever sent a patch scan, by the same rule. */
export async function countPatchScannedDevices(conditions: SQL[]): Promise<{ scanned: number; notScanned: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)`,
      scanned: sql<number>`count(*) filter (where ${hasPatchScan()})`,
    })
    .from(devices)
    .where(and(...conditions));
  const scanned = Number(row?.scanned ?? 0);
  return { scanned, notScanned: Number(row?.total ?? 0) - scanned };
}
