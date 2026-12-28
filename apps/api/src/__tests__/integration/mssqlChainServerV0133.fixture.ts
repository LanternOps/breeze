import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { backupChains } from '../../db/schema/applicationBackup';

/**
 * How the server of release v0.133.0 applies a SQL Server backup to its chain,
 * copied unchanged from services/backupResultPersistence.ts at that tag. It
 * stands in for a server that has not been updated yet. Do not fix it.
 */
function getStringValue(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function getFirstStringValue(metadata: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = getStringValue(metadata, key);
    if (value) {
      return value;
    }
  }
  return null;
}

export async function reconcileMssqlBackupChain(params: {
  orgId: string;
  deviceId: string;
  configId: string | null;
  snapshotDbId: string;
  timestamp: Date;
  metadata: Record<string, unknown>;
}): Promise<void> {
  const { orgId, deviceId, configId, snapshotDbId, timestamp, metadata } = params;

  if ((metadata.backupKind !== 'mssql_database' && metadata.backupKind !== 'mssql_backup') || !configId) {
    return;
  }

  const instance = getFirstStringValue(metadata, ['instance', 'instanceName']);
  const database = getFirstStringValue(metadata, ['database', 'databaseName']);
  const backupSubtype = getFirstStringValue(metadata, ['backupSubtype', 'mssqlBackupType']) ?? 'full';
  if (!instance || !database) {
    return;
  }

  const firstLsn = getStringValue(metadata, 'firstLsn');
  const lastLsn = getStringValue(metadata, 'lastLsn');
  const databaseBackupLsn = getStringValue(metadata, 'databaseBackupLsn');

  const [existingChain] = await db
    .select({
      id: backupChains.id,
      fullSnapshotId: backupChains.fullSnapshotId,
      chainMetadata: backupChains.chainMetadata,
    })
    .from(backupChains)
    .where(
      and(
        eq(backupChains.orgId, orgId),
        eq(backupChains.deviceId, deviceId),
        eq(backupChains.configId, configId),
        eq(backupChains.chainType, 'mssql'),
        eq(backupChains.targetName, database),
        eq(backupChains.targetId, instance)
      )
    )
    .limit(1);

  const existingMetadata =
    existingChain?.chainMetadata &&
    typeof existingChain.chainMetadata === 'object' &&
    !Array.isArray(existingChain.chainMetadata)
      ? { ...(existingChain.chainMetadata as Record<string, unknown>) }
      : {};

  const baseDatabaseBackupLsn =
    backupSubtype === 'full'
      ? databaseBackupLsn
      : getStringValue(existingMetadata, 'baseDatabaseBackupLsn');

  let health = 'active';
  let continuity = 'ok';
  let isActive = true;
  if (backupSubtype !== 'full') {
    if (!existingChain?.fullSnapshotId) {
      health = 'broken';
      continuity = 'missing_full_backup';
      isActive = false;
    } else if (
      baseDatabaseBackupLsn &&
      databaseBackupLsn &&
      baseDatabaseBackupLsn !== databaseBackupLsn
    ) {
      health = 'broken';
      continuity = 'database_backup_lsn_mismatch';
      isActive = false;
    }
  }

  const chainMetadata = {
    ...existingMetadata,
    health,
    continuity,
    instance,
    database,
    lastBackupAt: timestamp.toISOString(),
    lastBackupType: backupSubtype,
    lastFirstLsn: firstLsn,
    lastLastLsn: lastLsn,
    lastDatabaseBackupLsn: databaseBackupLsn,
    baseDatabaseBackupLsn,
    fullFirstLsn:
      backupSubtype === 'full'
        ? firstLsn
        : getStringValue(existingMetadata, 'fullFirstLsn'),
    fullLastLsn:
      backupSubtype === 'full'
        ? lastLsn
        : getStringValue(existingMetadata, 'fullLastLsn'),
  };

  const values = {
    orgId,
    deviceId,
    configId,
    chainType: 'mssql',
    targetName: database,
    targetId: instance,
    isActive,
    fullSnapshotId: backupSubtype === 'full' ? snapshotDbId : existingChain?.fullSnapshotId ?? null,
    chainMetadata,
    updatedAt: new Date(),
  };

  if (existingChain?.id) {
    await db
      .update(backupChains)
      .set(values)
      .where(eq(backupChains.id, existingChain.id));
    return;
  }

  await db.insert(backupChains).values({
    ...values,
    createdAt: new Date(),
  });
}
