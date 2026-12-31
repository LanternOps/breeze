/** A snapshot id that the server reserved for a backup, and until when it issued upload addresses for it. */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { backupJobs, backupStorageSessions } from '../../db/schema';

export async function giveUpReservation(
  d: { orgId: string; deviceId: string; configId: string; identity: string },
  snapshotId: string,
  o: { issuedUntil: Date | null; state?: string; updatedAt?: Date },
): Promise<void> {
  const { orgId, deviceId, configId, identity } = d;
  const updatedAt = (o.updatedAt ?? new Date(Date.now() - 20 * 86_400_000)).toISOString();
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`
      INSERT INTO backup_snapshot_id_reservations (snapshot_id, org_id, device_id, config_id, storage_identity, source, state, updated_at)
      VALUES (${snapshotId}, ${orgId}, ${deviceId}, ${configId}, ${identity}, 'server_minted', ${o.state ?? 'abandoned'}, ${updatedAt}::timestamptz)
    `);
    if (o.issuedUntil === null) return;
    const [job] = await db.insert(backupJobs).values({ orgId, deviceId, configId, status: 'failed' }).returning({ id: backupJobs.id });
    await db.insert(backupStorageSessions).values({
      orgId, deviceId, sourceDeviceId: deviceId, configId, storageIdentity: identity, jobId: job!.id, scope: 'snapshot_write',
      useFileIndex: false, tokenHash: createHash('sha256').update(snapshotId).digest('hex'), generation: 1, maxCalls: 10,
      maxResolvedObjects: 10, expiresAt: o.issuedUntil, deadline: o.issuedUntil, rateCallsAvailable: 1, rateObjectsAvailable: 1,
      rateRefilledAt: o.issuedUntil, reservationSnapshotId: snapshotId, reservationGeneration: 1, urlHorizonAt: o.issuedUntil,
    });
  });
}
