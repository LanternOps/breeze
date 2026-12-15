import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { backupJobs, backupSeedSeries, devices, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../db/schema';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE } from './backupHelperProtocols';
import { CommandDeliveryDeferredError } from './commandDeliveryRefusal';
import { PG_UUID_REGEX } from '../utils/uuid';

/** Gates dispatch only. An unknown setting or an empty canary list enables no organizations. */
export function progressiveSeedingEnabledForOrg(orgId: string): boolean {
  const setting = process.env.BACKUP_PROGRESSIVE_SEEDING?.trim().toLowerCase();
  if (setting === 'on') return true;
  if (setting !== 'canary' || !PG_UUID_REGEX.test(orgId)) return false;
  const ids = process.env.BACKUP_PROGRESSIVE_SEEDING_ORG_IDS ?? '';
  return ids.split(',').some((id) => id.trim().toLowerCase() === orgId.toLowerCase());
}

/**
 * Recheck after the dispatch stamp. The beat carrying the command wins, including
 * null. A push without a beat reads the latest stored capability. Refusal is a
 * return value so a caller can throw *after* the cancellation savepoint commits.
 */
export function checkSeedDelivery(
  jobId: string,
  deviceId: string,
  reported?: number | null,
): Promise<'seeding_disabled' | 'helper_downgraded' | 'seed_job_unavailable' | null> {
  return withSystemDbAccessContextIsolated(async () => {
    if (!PG_UUID_REGEX.test(jobId)) return 'seed_job_unavailable';
    const liveStamp = and(
      eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId),
      isNotNull(backupJobs.seedOrdinal), inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
    );
    const [job] = await db.select({
      orgId: backupJobs.orgId, capability: devices.backupSeedProtocolVersion,
    }).from(backupJobs).innerJoin(devices, and(
      eq(devices.id, backupJobs.deviceId), eq(devices.orgId, backupJobs.orgId),
    )).where(liveStamp).limit(1);
    if (!job) return 'seed_job_unavailable';
    const enabled = progressiveSeedingEnabledForOrg(job.orgId);
    const capability = reported === undefined ? job.capability : reported;
    if (enabled && capability === null) throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
    if (enabled && capability === 1) return null;

    const reason = enabled ? 'helper_downgraded' : 'seeding_disabled';
    const now = new Date();
    const [cancelled] = await db.update(backupJobs).set({
      status: 'cancelled', errorLog: reason, completedAt: now, updatedAt: now,
    }).where(liveStamp).returning({ seriesId: backupJobs.seedSeriesId });
    if (cancelled?.seriesId) {
      await db.update(backupSeedSeries).set({
        hold: enabled ? 'helper_downgraded' : 'paused', holdReason: reason, updatedAt: now,
      }).where(and(
        eq(backupSeedSeries.id, cancelled.seriesId), eq(backupSeedSeries.orgId, job.orgId),
        eq(backupSeedSeries.deviceId, deviceId), isNull(backupSeedSeries.closedAt), isNull(backupSeedSeries.hold),
      ));
    }
    return reason;
  });
}
