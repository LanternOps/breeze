import { and, eq, getTableColumns, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { MssqlBackupChain, MssqlBackupChainsAnswer, MssqlBackupChainSnapshot } from '@breeze/shared';
import { db } from '../../db';
import { backupSnapshots, devices } from '../../db/schema';
import { backupChains } from '../../db/schema/applicationBackup';
import { isPrivateCheckpoint } from '../../services/backupSeedProtection';

/** The most backups listed for one chain. The answer names it. */
export const MSSQL_SNAPSHOTS_PER_CHAIN = 10;

type ChainRow = {
  chain: typeof backupChains.$inferSelect;
  deviceDisplayName: string | null;
  deviceHostname: string | null;
  fullBackupAt: Date | null;
};

function storedText(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function storedTime(metadata: Record<string, unknown>, key: string): string | null {
  const time = Date.parse(storedText(metadata, key) ?? '');
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Only a chain that names its instance can be matched with backups. */
function identifiesItsBackups(chain: ChainRow['chain']): boolean {
  return chain.chainType === 'mssql' && !!chain.targetId;
}

/**
 * The chain as the page draws it. `chain_metadata` is an open container
 * written by services/backupResultPersistence.ts, so nothing in it is taken
 * for granted: a missing or damaged value is null, never an error.
 */
function toMssqlBackupChain(row: ChainRow, snapshots: MssqlBackupChainSnapshot[] | null): MssqlBackupChain {
  const { chain } = row;
  const stored = chain.chainMetadata;
  const metadata = stored && typeof stored === 'object' && !Array.isArray(stored)
    ? stored as Record<string, unknown>
    : {};
  // Retention clears the pointer to a full backup that it removes and leaves
  // the stored state as it was, so without a pointer the stored state is old.
  const hasFullBackup = chain.fullSnapshotId !== null;
  return {
    ...chain,
    createdAt: chain.createdAt.toISOString(),
    updatedAt: chain.updatedAt.toISOString(),
    deviceName: row.deviceDisplayName || row.deviceHostname || null,
    database: chain.targetName,
    instance: chain.targetId || storedText(metadata, 'instance'),
    health: hasFullBackup ? storedText(metadata, 'health') : 'broken',
    continuity: hasFullBackup ? storedText(metadata, 'continuity') : 'missing_full_backup',
    lastBackupAt: storedTime(metadata, 'lastBackupAt'),
    lastBackupType: storedText(metadata, 'lastBackupType'),
    lastFullBackupAt: row.fullBackupAt?.toISOString() ?? null,
    snapshots,
  };
}

function compareChains(a: MssqlBackupChain, b: MssqlBackupChain): number {
  const broken = (chain: MssqlBackupChain) => (chain.health === 'broken' ? 0 : 1);
  return broken(a) - broken(b)
    || (a.deviceName ?? '').localeCompare(b.deviceName ?? '')
    || a.deviceId.localeCompare(b.deviceId)
    || a.database.localeCompare(b.database)
    || (a.instance ?? '').localeCompare(b.instance ?? '')
    || a.id.localeCompare(b.id);
}

/** The latest backups of every chain that `visible` selects, in one read. */
async function loadChainSnapshots(visible: ReturnType<typeof and>): Promise<Map<string, MssqlBackupChainSnapshot[]>> {
  const metadataText = (...keys: string[]) => sql<string | null>`coalesce(${sql.join(
    keys.map((key) => sql`nullif(${backupSnapshots.metadata}->>${key}, '')`),
    sql`, `,
  )})`;
  // The names under which services/backupResultPersistence.ts reads them.
  const ranked = db
    .select({
      chainId: sql<string>`${backupChains.id}`.as('chain_id'),
      snapshotId: sql<string>`${backupSnapshots.id}`.as('snapshot_row_id'),
      type: metadataText('backupSubtype', 'mssqlBackupType').as('backup_subtype'),
      timestamp: backupSnapshots.timestamp,
      size: backupSnapshots.size,
      position: sql<number>`row_number() over (
        partition by ${backupChains.id} order by ${backupSnapshots.timestamp} desc, ${backupSnapshots.id} desc
      )`.as('position'),
    })
    .from(backupChains)
    .innerJoin(backupSnapshots, and(
      eq(backupSnapshots.orgId, backupChains.orgId),
      eq(backupSnapshots.deviceId, backupChains.deviceId),
      eq(backupSnapshots.configId, backupChains.configId),
      sql`${backupSnapshots.metadata}->>'backupKind' in ('mssql_database', 'mssql_backup')`,
      sql`${metadataText('database', 'databaseName')} = ${backupChains.targetName}`,
      sql`${metadataText('instance', 'instanceName')} = ${backupChains.targetId}`,
      sql`not ${isPrivateCheckpoint()}`,
    ))
    .where(and(visible, eq(backupChains.chainType, 'mssql'), isNotNull(backupChains.targetId)))
    .as('ranked');

  const rows = await db
    .select()
    .from(ranked)
    .where(lte(ranked.position, MSSQL_SNAPSHOTS_PER_CHAIN))
    .orderBy(ranked.chainId, ranked.position);

  const byChain = new Map<string, MssqlBackupChainSnapshot[]>();
  for (const row of rows) {
    const list = byChain.get(row.chainId) ?? [];
    list.push({
      id: row.snapshotId,
      type: row.type,
      timestamp: row.timestamp.toISOString(),
      sizeBytes: row.size,
    });
    byChain.set(row.chainId, list);
  }
  return byChain;
}

/**
 * The backup chains of an organization, limited to `authorizedDeviceIds` when
 * the caller is limited to sites. Runs in the request's database context.
 */
export async function listMssqlBackupChains(
  orgId: string,
  authorizedDeviceIds: string[] | null,
): Promise<MssqlBackupChainsAnswer> {
  const visible = and(
    eq(backupChains.orgId, orgId),
    authorizedDeviceIds ? inArray(backupChains.deviceId, authorizedDeviceIds) : undefined,
  );
  const rows: ChainRow[] = await db
    .select({
      chain: getTableColumns(backupChains),
      deviceDisplayName: devices.displayName,
      deviceHostname: devices.hostname,
      fullBackupAt: backupSnapshots.timestamp,
    })
    .from(backupChains)
    .leftJoin(devices, and(eq(devices.id, backupChains.deviceId), eq(devices.orgId, backupChains.orgId)))
    .leftJoin(backupSnapshots, and(
      eq(backupSnapshots.id, backupChains.fullSnapshotId),
      eq(backupSnapshots.orgId, backupChains.orgId),
      eq(backupSnapshots.deviceId, backupChains.deviceId),
    ))
    .where(visible);

  const snapshots = rows.some((row) => identifiesItsBackups(row.chain))
    ? await loadChainSnapshots(visible)
    : new Map<string, MssqlBackupChainSnapshot[]>();

  return {
    data: rows
      .map((row) => toMssqlBackupChain(
        row,
        identifiesItsBackups(row.chain) ? snapshots.get(row.chain.id) ?? [] : null,
      ))
      .sort(compareChains),
    snapshotsPerChain: MSSQL_SNAPSHOTS_PER_CHAIN,
  };
}
