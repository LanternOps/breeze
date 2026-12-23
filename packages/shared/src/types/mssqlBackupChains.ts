/**
 * The answer of `GET /backup/mssql/chains`: the backup chains of SQL Server
 * databases. The route builds it and the SQL Server backup tab draws it, so
 * both sides use these types.
 */

/** One backup that belongs to a chain. */
export type MssqlBackupChainSnapshot = {
  /** Row id in `backup_snapshots`. */
  id: string;
  /** Stored code (`full`, `differential`, `log`), or null when none was stored. */
  type: string | null;
  timestamp: string;
  sizeBytes: number | null;
};

export type MssqlBackupChain = {
  id: string;
  orgId: string;
  deviceId: string;
  /** Display name of the device, else its hostname. */
  deviceName: string | null;
  configId: string;
  chainType: string;
  targetName: string;
  targetId: string | null;
  database: string;
  /** Null when no instance was stored with the chain. */
  instance: string | null;
  isActive: boolean;
  /**
   * `active`: the last backup found no break when it was recorded. It does not say
   * that every backup since the full one is still stored, or that a restore works.
   * `broken`: a break was recorded, or the chain has no full backup.
   * Null when nothing was stored.
   */
  health: string | null;
  /** Stored code that says why a chain is broken; `ok` when it is not. */
  continuity: string | null;
  lastBackupAt: string | null;
  lastBackupType: string | null;
  /** The time of the full backup that the chain builds on; null when none is stored. */
  lastFullBackupAt: string | null;
  fullSnapshotId: string | null;
  /**
   * The latest backups, newest first, at most `snapshotsPerChain` of them.
   * Null when the stored data does not say which backups belong to the chain,
   * which is not the same as an empty list.
   */
  snapshots: MssqlBackupChainSnapshot[] | null;
  /** The stored metadata as it is. Prefer the named fields above. */
  chainMetadata: unknown;
  createdAt: string;
  updatedAt: string;
};

export type MssqlBackupChainsAnswer = {
  /** Broken chains first, then by device, database and instance. */
  data: MssqlBackupChain[];
  /** The most backups that one chain lists. */
  snapshotsPerChain: number;
};
