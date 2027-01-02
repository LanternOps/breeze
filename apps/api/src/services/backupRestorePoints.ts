import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { backupProviderDevices, backupSnapshots, devices } from '../db/schema';
import { getProviderCoverageForDevices } from './backupHealthReadModel';
import { isPrivateCheckpoint } from './backupSeedProtection';

/**
 * How many restore points an organization has, and the devices behind them.
 * A device that is decommissioned is left out of `deviceIds`, and so is one
 * whose only backups failed their integrity check: those are never restored.
 * Their restore points still count.
 *
 * `count` is the number of rows of `GET /backup/snapshots`, which the overview
 * opens from it: that list holds a part of an unfinished first backup, whose
 * files can be restored one by one, and leaves out a private part of a later
 * one. Such a part is no complete backup, so it never adds to `deviceIds`:
 * `firstBackupUnfinished` says that a device here has one.
 */
export async function readRestorePoints(orgId: string, deviceScope?: SQL): Promise<{ count: number; deviceIds: string[]; firstBackupUnfinished: boolean }> {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      deviceIds: sql<string[] | null>`jsonb_agg(distinct ${backupSnapshots.deviceId}) filter (where ${devices.status} <> 'decommissioned' and ${backupSnapshots.integrityStatus} <> 'attestation_failed' and ${backupSnapshots.coverageKind} is distinct from 'seed_checkpoint')`,
      firstBackupUnfinished: sql<boolean | null>`bool_or(${devices.status} <> 'decommissioned' and ${backupSnapshots.coverageKind} is not distinct from 'seed_checkpoint')`,
    })
    .from(backupSnapshots)
    .leftJoin(devices, eq(devices.id, backupSnapshots.deviceId))
    .where(and(eq(backupSnapshots.orgId, orgId), deviceScope, sql`not ${isPrivateCheckpoint()}`));
  return { count: row?.count ?? 0, deviceIds: row?.deviceIds ?? [], firstBackupUnfinished: row?.firstBackupUnfinished ?? false };
}

/**
 * What a connected third-party provider keeps for an organization: the devices
 * it covers, with or without a backup policy here, and whether it has any
 * backup at all, also of something that is no device here. A caller limited to
 * sites (`allowedDeviceIds`) is told of linked devices only.
 */
export async function readProviderBackups(
  orgId: string,
  allowedDeviceIds: string[] | null,
): Promise<{ hasBackup: boolean; deviceIds: string[] }> {
  if (allowedDeviceIds?.length === 0) return { hasBackup: false, deviceIds: [] };
  const [row] = await db
    .select({
      hasBackup: sql<boolean | null>`bool_or(${backupProviderDevices.lastSuccessAt} is not null)`,
      linked: sql<string[] | null>`jsonb_agg(distinct ${devices.id}) filter (where ${devices.status} <> 'decommissioned')`,
    })
    .from(backupProviderDevices)
    .leftJoin(devices, eq(devices.id, backupProviderDevices.breezeDeviceId))
    .where(and(
      eq(backupProviderDevices.orgId, orgId),
      allowedDeviceIds ? inArray(backupProviderDevices.breezeDeviceId, allowedDeviceIds) : undefined,
    ));
  const coverage = await getProviderCoverageForDevices(orgId, row?.linked ?? []);
  return {
    hasBackup: row?.hasBackup ?? false,
    deviceIds: [...coverage].filter(([, { covered }]) => covered).map(([deviceId]) => deviceId),
  };
}
