import { and, eq, inArray } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import { devices } from '../../db/schema';

/**
 * Restore/verification/snapshot screens identify rows by device UUID. Attach a
 * human name (display name, then hostname), the hostname on its own and the
 * operating system to already-authorized rows. A lookup failure degrades to null names rather than
 * failing the list (#7213). A row with no device (an unattributed SLA event)
 * gets nulls.
 */
export async function attachDeviceNames<T extends { deviceId: string | null }>(
  orgId: string,
  rows: T[],
): Promise<Array<T & { deviceName: string | null; deviceHostname: string | null; deviceOsType: string | null }>> {
  const ids = [...new Set(rows.flatMap((r) => (r.deviceId ? [r.deviceId] : [])))];
  if (ids.length === 0) return rows.map((r) => ({ ...r, deviceName: null, deviceHostname: null, deviceOsType: null }));
  const names = new Map<string, { deviceName: string | null; deviceHostname: string | null; deviceOsType: string | null }>();
  try {
    // Savepoint so a failed lookup rolls back and the caller's transaction survives (#11203).
    const found = await withDbTransaction(async () => db
      .select({ id: devices.id, displayName: devices.displayName, hostname: devices.hostname, osType: devices.osType })
      .from(devices)
      .where(and(eq(devices.orgId, orgId), inArray(devices.id, ids))));
    for (const d of found) {
      const deviceHostname = d.hostname?.trim() || null;
      names.set(d.id, { deviceName: d.displayName?.trim() || deviceHostname, deviceHostname, deviceOsType: d.osType ?? null });
    }
  } catch (err) {
    console.error('[backup] device name lookup failed', { orgId, deviceCount: rows.length }, err);
  }
  return rows.map((r) => ({
    ...r,
    ...((r.deviceId && names.get(r.deviceId)) || { deviceName: null, deviceHostname: null, deviceOsType: null }),
  }));
}

/**
 * Restore-as-VM, instant boot and the rebuild engine all persist restoreType
 * 'full'; tell them apart so the UI neither labels them "full restore" nor
 * offers file-restore actions (Cancel) on them.
 */
export function restoreModeFromTargetConfig(config: unknown): 'instant_boot' | 'vm' | 'rebuild' | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const c = config as Record<string, unknown>;
  if (c.mode === 'instant_boot') return 'instant_boot';
  // REBUILD_VHDX_RESTORE_MODE in services/vmRestoreRebuildEngine.ts (not
  // imported: that module drags the whole rebuild dispatch chain in here).
  if (c.mode === 'rebuild_vhdx') return 'rebuild';
  if (typeof c.hypervisor === 'string' && typeof c.vmName === 'string') return 'vm';
  return null;
}
