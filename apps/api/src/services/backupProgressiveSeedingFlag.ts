import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { backupJobs, backupSeedSeries, devices, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../db/schema';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE, supportsBackupSeed } from './backupHelperProtocols';
import { CommandDeliveryDeferredError } from './commandDeliveryRefusal';
import { PG_UUID_REGEX } from '../utils/uuid';

/** An unknown setting or an empty canary list enables no organizations. */
function rolledOutTo(value: string | undefined, orgId: string): boolean {
  const setting = value?.trim().toLowerCase();
  if (setting === 'on') return true;
  if (setting !== 'canary' || !PG_UUID_REGEX.test(orgId)) return false;
  const ids = process.env.BACKUP_PROGRESSIVE_SEEDING_ORG_IDS ?? '';
  return ids.split(',').some((id) => id.trim().toLowerCase() === orgId.toLowerCase());
}

/** Gates dispatch only. */
export function progressiveSeedingEnabledForOrg(orgId: string): boolean {
  return rolledOutTo(process.env.BACKUP_PROGRESSIVE_SEEDING, orgId);
}

/**
 * Whether a later backup of this organization may be saved in parts too. It
 * narrows the setting above and shares its canary list. Retention does not ask:
 * it keeps the previous complete backup of an open series by itself
 * (`protectedBaseQuery`), also after this setting is switched off.
 */
export function laterBackupPartsEnabledForOrg(orgId: string): boolean {
  return progressiveSeedingEnabledForOrg(orgId) && rolledOutTo(process.env.BACKUP_PROGRESSIVE_SEEDING_LATER, orgId);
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
  autoBase?: string,
): Promise<'seeding_disabled' | 'helper_downgraded' | 'seed_job_unavailable' | 'ordinary' | null> {
  return withSystemDbAccessContextIsolated(async () => {
    if (!PG_UUID_REGEX.test(jobId)) return 'seed_job_unavailable';
    const liveJob = and(
      eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId),
      inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
    );
    const liveStamp = and(liveJob, isNotNull(backupJobs.seedOrdinal));
    // This module is read by the ones that own the series.
    const { laterSeriesSql } = await import('./backupSeedBlock');
    const [job] = await db.select({
      seedOrdinal: backupJobs.seedOrdinal, baseSnapshotId: backupJobs.baseSnapshotId,
      autoSlice: sql<boolean>`${backupJobs.seedResult}->'dispatch'->'autoSlice' = 'true'::jsonb`,
      seriesId: backupJobs.seedSeriesId,
      // Only the first part of a later backup says so in its own stamp.
      laterSeries: sql<boolean>`exists (select 1 from backup_seed_series
        where backup_seed_series.id = ${backupJobs.seedSeriesId} and backup_seed_series.org_id = ${backupJobs.orgId}
          and backup_seed_series.device_id = ${backupJobs.deviceId} and ${laterSeriesSql()})`,
      orgId: backupJobs.orgId, capability: devices.backupSeedProtocolVersion,
    }).from(backupJobs).innerJoin(devices, and(
      eq(devices.id, backupJobs.deviceId), eq(devices.orgId, backupJobs.orgId),
    )).where(autoBase ? liveJob : liveStamp).limit(1);
    if (!job || (autoBase && autoBase !== job.baseSnapshotId)) return 'seed_job_unavailable';
    // A deferred refresher can replay the original command after the job
    // was downgraded. Only resend it against the very same pinned base.
    if (autoBase && !job.autoSlice) return job.seedOrdinal === null && !job.seriesId ? 'ordinary' : 'seed_job_unavailable';
    const enabled = job.autoSlice || job.laterSeries
      ? laterBackupPartsEnabledForOrg(job.orgId) : progressiveSeedingEnabledForOrg(job.orgId);
    const capability = reported === undefined ? job.capability : reported;
    if (enabled && capability === null) throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
    if (enabled && job.autoSlice && capability === 2) return null;
    if (enabled && !job.autoSlice) {
      if (supportsBackupSeed(capability)) return null;
    }

    const reason = enabled ? 'helper_downgraded' : 'seeding_disabled';
    const now = new Date();
    const [changed] = await db.update(backupJobs).set(job.autoSlice ? {
      seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null, updatedAt: now,
    } : {
      status: 'cancelled', errorLog: reason, completedAt: now, updatedAt: now,
    }).where(and(liveStamp, eq(backupJobs.orgId, job.orgId), job.autoSlice
      ? sql`${backupJobs.seedResult}->'dispatch'->'autoSlice' = 'true'::jsonb` : undefined))
      .returning({seriesId: backupJobs.seedSeriesId});
    if (!changed && job.autoSlice) return 'seed_job_unavailable';
    const seriesId = job.autoSlice ? job.seriesId : changed?.seriesId;
    if (seriesId) {
      await db.update(backupSeedSeries).set({
        hold: enabled ? 'helper_downgraded' : 'paused', holdReason: reason, updatedAt: now,
      }).where(and(
        eq(backupSeedSeries.id, seriesId), eq(backupSeedSeries.orgId, job.orgId),
        eq(backupSeedSeries.deviceId, deviceId), isNull(backupSeedSeries.closedAt), isNull(backupSeedSeries.hold),
      ));
    }
    return job.autoSlice ? 'ordinary' : reason;
  });
}
