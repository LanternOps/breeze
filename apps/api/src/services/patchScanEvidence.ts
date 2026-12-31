import { and, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands, devicePatches, devices } from '../db/schema';

/**
 * Linux distributions whose packages the agent can scan (apt, dnf or yum), as
 * `os_version` starts. On any other one a scan finds nothing because it looks
 * at nothing, and says so nowhere.
 */
const SCANNABLE_LINUX = '^(linux )?(debian|ubuntu|raspbian|linuxmint|pop|kali|rhel|red ?hat|redhat|centos|rocky|alma|fedora|oracle|amazon)';

/**
 * Whether the device of the outer statement ever sent a patch scan:
 *
 * - it reported a full scan that covered the updates of its operating system
 *   (`devices.last_patch_scan_at`), also one that found nothing. Tested first:
 *   it reads nothing but the device row. The other two are for agents that do
 *   not send such a report; or
 * - it has a `device_patches` row, installed or outstanding, from any source; or
 * - a scan that someone asked for completed and found nothing. It leaves no
 *   row: an up to date Linux device has none, because its installed packages
 *   are not stored. Only a scan of every source, without a warning (the agent
 *   completes a scan whose provider failed, and warns), of a device that was in
 *   this organization, on a system that the agent can scan.
 *
 * A device without any was not measured; it is neither compliant nor missing
 * patches. `device_commands` has no row security, so it is read only for the
 * outer `devices` row. The type is a literal for its partial index
 * (`idx_device_commands_keep_newest`). Command retention keeps a device's newest
 * scan whatever its age, so a clean one is lost only when it is past the window
 * and a later scan failed or proves nothing; the device then reads "not scanned".
 */
export function patchScanEvidenceSql(): SQL {
  return sql`(${devices.lastPatchScanAt} IS NOT NULL
    OR EXISTS (SELECT 1 FROM ${devicePatches} evidence WHERE evidence.device_id = ${devices.id} AND evidence.org_id IS NOT DISTINCT FROM ${devices.orgId})
    OR EXISTS (SELECT 1 FROM ${deviceCommands} scan
      WHERE scan.device_id = ${devices.id} AND scan.type = 'patch_scan' AND scan.status = 'completed'
        AND scan.submitted_org_id = ${devices.orgId}
        AND coalesce(scan.payload->>'source', '') = ''
        AND scan.result->>'stdout' LIKE '%"warning":""%'
        AND (${devices.osType} <> 'linux' OR ${devices.osVersion} ~* ${sql.raw(`'${SCANNABLE_LINUX}'`)})))`;
}

/** The devices, of the ones given, that ever sent a patch scan ({@link patchScanEvidenceSql}). */
export async function loadPatchScannedDevices(deviceIds: readonly string[]): Promise<Set<string>> {
  if (deviceIds.length === 0) return new Set();
  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(inArray(devices.id, [...deviceIds]), patchScanEvidenceSql()));
  return new Set(rows.map((row) => row.id));
}

/** How many of the devices that match ever sent a patch scan, by the same rule. */
export async function countPatchScannedDevices(conditions: SQL[]): Promise<{ scanned: number; notScanned: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)`,
      scanned: sql<number>`count(*) filter (where ${patchScanEvidenceSql()})`,
    })
    .from(devices)
    .where(and(...conditions));
  const scanned = Number(row?.scanned ?? 0);
  return { scanned, notScanned: Number(row?.total ?? 0) - scanned };
}
