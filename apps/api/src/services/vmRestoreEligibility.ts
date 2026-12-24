import { vmRestoreRefusal, type VmRestoreRefusal } from '@breeze/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, devices } from '../db/schema';
import { resolveSnapshotPlatform } from './bareMetalRebuildSchemas';

/**
 * `jobId` and `deviceId` are required: a caller that leaves them out would let a
 * backup of the system state, or of a device that does not run Windows, pass.
 */
type SnapshotSource = {
  backupType?: string | null;
  metadata?: unknown;
  layoutManifest?: unknown;
  jobId: string | null;
  deviceId: string | null;
};

/** The operating system of each of these devices; one that is not found is not in the map. */
export async function deviceOsTypes(deviceIds: string[]): Promise<Map<string, string>> {
  if (deviceIds.length === 0) return new Map();
  const rows = await db
    .select({ id: devices.id, osType: devices.osType })
    .from(devices)
    .where(inArray(devices.id, [...new Set(deviceIds)]));
  return new Map(rows.map((row) => [row.id, row.osType]));
}

/**
 * Which of these jobs ran a system image selection without the whole machine.
 * Such a run stores the disk layout and the system state and no files
 * (`resolveBackupTargets`), and only its job says so. A job without a recorded
 * selection is not named: nothing is known about it.
 */
export async function systemStateOnlyJobIds(jobIds: string[]): Promise<Set<string>> {
  if (jobIds.length === 0) return new Set();
  const rows = await db
    .select({ id: backupJobs.id })
    .from(backupJobs)
    .where(and(
      inArray(backupJobs.id, jobIds),
      eq(backupJobs.backupMode, 'system_image'),
      sql`${backupJobs.modeTargets} is not null`,
      sql`(${backupJobs.modeTargets} ->> 'wholeMachine') is distinct from 'true'`,
    ));
  return new Set(rows.map((row) => row.id));
}

/** Why a backup_snapshots row cannot become a virtual machine (null: it can). */
export async function snapshotVmRestoreRefusal(
  snapshot: SnapshotSource,
  engine: 'hyperv' | 'rebuild',
): Promise<VmRestoreRefusal | null> {
  const kind = (snapshot.metadata as { backupKind?: unknown } | null | undefined)?.backupKind;
  const source = {
    backupType: snapshot.backupType,
    backupKind: typeof kind === 'string' ? kind : null,
    layoutPlatform: resolveSnapshotPlatform(snapshot.layoutManifest),
  };
  let refusal = vmRestoreRefusal(source, engine);
  if (!refusal && engine === 'hyperv' && !source.layoutPlatform && snapshot.deviceId) {
    const deviceOs = (await deviceOsTypes([snapshot.deviceId])).get(snapshot.deviceId);
    refusal = vmRestoreRefusal({ ...source, deviceOs }, engine);
  }
  if (refusal || snapshot.backupType !== 'system_image' || !snapshot.jobId) return refusal;
  const systemStateOnly = (await systemStateOnlyJobIds([snapshot.jobId])).has(snapshot.jobId);
  return vmRestoreRefusal({ ...source, systemStateOnly }, engine);
}
