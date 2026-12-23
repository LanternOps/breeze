/**
 * What keeps a snapshot from backup retention beyond the hold and
 * immutability flags stored on its own row, for the snapshot API:
 *
 *   policyHeldDeviceIds  devices with a legal hold in effect now from a backup
 *                        policy or a configuration policy. Retention keeps
 *                        every snapshot of such a device (jobs/backupRetention.ts
 *                        resolves the same hold per row).
 *   keptRestorePointIds  snapshots retention keeps past their expiry because
 *                        each is its device and configuration's last restore
 *                        point.
 *
 * Read on the request's own connection and transaction, under the requester's
 * row-level security: partner-wide policies resolve there through their
 * read-only partner-wide branch. A fixed number of statements however many
 * devices are listed. Callers pass only devices the requester is already
 * authorized to read.
 *
 * The reason is enrichment. A failure here is logged once and answered with
 * null, so the caller can leave the reason out instead of failing the whole
 * response; the reads run in a savepoint so that failure does not abort the
 * request's transaction.
 */
import { protectedBaseQuery } from './backupSeedProtection';
import { db, withDbTransactionIfHeld } from '../db';
import { findPolicyBackupLegalHeldDeviceIds } from './erasureBackupLegalHold';
import { snapshotsKeptPastExpiry, type ListedRetentionSnapshot } from '../jobs/backupRetention';

export type RetentionBlockers = {
  policyHeldDeviceIds: ReadonlySet<string>;
  /** ISO time when the series began keeping an expired restore point. */
  seedProtectedSince?: ReadonlyMap<string, string>;
  keptRestorePointIds: ReadonlySet<string>;
};

/**
 * `keptRestorePoints: false` skips the kept-restore-point read (it loads every
 * snapshot of the devices) and answers it as empty: for a caller that knows
 * no snapshot it reports on can be one.
 */
export async function resolveRetentionBlockers(
  orgId: string,
  deviceIds: readonly string[],
  options: {
    keptRestorePoints?: boolean;
    /**
     * The snapshot rows the response lists. Given, `keptRestorePointIds`
     * covers only these and reads only the rows that decide them, not every
     * snapshot of the devices.
     */
    listedSnapshots?: readonly ListedRetentionSnapshot[];
  } = {},
): Promise<RetentionBlockers | null> {
  const devices = [...new Set(deviceIds)];
  if (devices.length === 0) return { policyHeldDeviceIds: new Set(), keptRestorePointIds: new Set() };
  const readKeptRestorePoints = options.keptRestorePoints !== false;

  try {
    return await withDbTransactionIfHeld(async () => {
      // In sequence, inside the savepoint: they share one connection.
      const policyHeldDeviceIds = await findPolicyBackupLegalHeldDeviceIds(orgId, devices);
      const keptRestorePointIds = readKeptRestorePoints
        ? await snapshotsKeptPastExpiry(orgId, devices, options.listedSnapshots)
        : new Set<string>();
      const now = new Date();
      const expired = options.listedSnapshots?.filter(row => row.expiresAt && row.expiresAt <= now);
      if (!expired?.length) return {policyHeldDeviceIds, keptRestorePointIds};
      const pins = await db.execute<{id: string; protectedSince: Date | string}>(
        protectedBaseQuery({orgId, snapshotIds: expired.map(row => row.id)}));
      const seedProtectedSince = new Map(pins.map(pin => [pin.id, new Date(pin.protectedSince).toISOString()]));
      return { policyHeldDeviceIds, keptRestorePointIds, seedProtectedSince };
    });
  } catch (error) {
    console.error(
      '[backupRetentionBlockers] Could not work out what keeps these snapshots from retention; ' +
        'answering without retentionBlockedReason',
      { orgId, devices: devices.length, error: error instanceof Error ? error.message : String(error) },
    );
    return null;
  }
}
