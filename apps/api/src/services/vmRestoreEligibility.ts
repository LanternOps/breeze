import { vmRestoreRefusal, type VmRestoreRefusal } from '@breeze/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, devices } from '../db/schema';
import { resolveSnapshotPlatform } from './bareMetalRebuildSchemas';
import { installStartedAt } from './deviceReattach/evidence';

/**
 * `jobId` and `deviceId` are required: a caller that leaves them out would let a
 * backup of the system state, or of a device that does not run Windows, pass.
 */
type SnapshotSource = SystemSource & {
  backupType?: string | null;
  metadata?: unknown;
  layoutManifest?: unknown;
  jobId: string | null;
};

/** Without `timestamp` and `systemStateManifest`, the present system of the device decides. */
type SystemSource = {
  deviceId: string | null;
  timestamp?: Date | null;
  systemStateManifest?: unknown;
};

/**
 * The operating system each of these backups holds, in the same order. The
 * recorded system state names it; else it is the system of the device, unless
 * the device was set up again after the backup. Null: not known.
 */
export async function backedUpSystems(snapshots: SystemSource[]): Promise<Array<string | null>> {
  const deviceIds = [...new Set(snapshots.flatMap((snapshot) => snapshot.deviceId ?? []))];
  const rows = deviceIds.length === 0 ? [] : await db
    .select({
      id: devices.id,
      osType: devices.osType,
      createdAt: devices.createdAt,
      enrolledAt: devices.enrolledAt,
      installEnrolledAt: devices.installEnrolledAt,
      incarnationStartedAt: devices.incarnationStartedAt,
    })
    .from(devices)
    .where(inArray(devices.id, deviceIds));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return snapshots.map(({ deviceId, timestamp, systemStateManifest }) => {
    const recorded = (systemStateManifest as { platform?: unknown } | null | undefined)?.platform;
    if (typeof recorded === 'string' && recorded) return recorded;
    const device = deviceId ? byId.get(deviceId) : undefined;
    if (!device || (timestamp && timestamp < installStartedAt(device))) return null;
    return device.osType;
  });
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
  if (!refusal && engine === 'hyperv' && !source.layoutPlatform) {
    const [deviceOs] = await backedUpSystems([snapshot]);
    refusal = vmRestoreRefusal({ ...source, deviceOs }, engine);
  }
  if (refusal || snapshot.backupType !== 'system_image' || !snapshot.jobId) return refusal;
  const systemStateOnly = (await systemStateOnlyJobIds([snapshot.jobId])).has(snapshot.jobId);
  return vmRestoreRefusal({ ...source, systemStateOnly }, engine);
}
