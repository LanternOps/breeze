/**
 * #13899 — since when a backup schedule has covered a device that never ran a
 * backup. The dates of the policy cannot tell: a schedule or a destination can
 * be added to it later, a device can move under it, and it can be switched off
 * and on again. So the moment is stored on the device when the monitor first
 * sees it covered, and cleared when it no longer is.
 */
import { and, asc, eq, exists, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { backupJobs, devices } from '../db/schema';
import { resolveBackupConfigForDevice } from './featureConfigResolver';
import { captureException } from './sentry';

const PAGE_SIZE = 500;

/** A backup policy with a schedule and a destination applies to the device. */
async function hasBackupSchedule(deviceId: string): Promise<boolean> {
  const policy = await resolveBackupConfigForDevice(deviceId);
  const schedule = policy?.settings?.schedule as Record<string, unknown> | null | undefined;
  return !!policy?.configId && typeof schedule?.frequency === 'string' && typeof schedule.time === 'string';
}

const clearCoverage = (deviceId: string) =>
  // own-device-row-allowlisted: backup-covered-since
  db.update(devices).set({ backupCoveredSince: null }).where(eq(devices.id, deviceId));

/** For a device without any backup job: since when it is covered, starting now if it was not before. Null = it is not. */
export async function backupCoveredSince(deviceId: string): Promise<Date | null> {
  const covered = await hasBackupSchedule(deviceId);
  const [device] = await db
    .select({ since: devices.backupCoveredSince })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (!device) return null;
  if (!covered) {
    if (device.since) await clearCoverage(deviceId);
    return null;
  }
  if (device.since) return device.since;
  const now = new Date();
  // own-device-row-allowlisted: backup-covered-since
  await db.update(devices).set({ backupCoveredSince: now })
    .where(and(eq(devices.id, deviceId), isNull(devices.backupCoveredSince)));
  return now;
}

/**
 * Clears the moment for every device that is no longer covered or has run a
 * backup since. The monitor alone cannot do it: it usually comes from the same
 * policy as the schedule, so it is not evaluated while that policy is off.
 * Call it with no DB context held.
 */
export async function clearEndedBackupCoverage(): Promise<void> {
  // own-device-row-allowlisted: backup-covered-since
  await withSystemDbAccessContext(() => db
    .update(devices)
    .set({ backupCoveredSince: null })
    .where(and(
      isNotNull(devices.backupCoveredSince),
      or(
        eq(devices.status, 'decommissioned'),
        exists(db.select({ one: sql`1` }).from(backupJobs).where(eq(backupJobs.deviceId, devices.id))),
      ),
    )), 'backupCoverage.clearStarted');
  let after: string | null = null;
  for (;;) {
    const page: Array<{ id: string }> = await withSystemDbAccessContext(() => db
      .select({ id: devices.id })
      .from(devices)
      .where(and(isNotNull(devices.backupCoveredSince), after ? gt(devices.id, after) : undefined))
      .orderBy(asc(devices.id))
      .limit(PAGE_SIZE), 'backupCoverage.page');
    for (const { id } of page) {
      try {
        await withSystemDbAccessContext(async () => {
          if (!(await hasBackupSchedule(id))) await clearCoverage(id);
        }, 'backupCoverage.device');
      } catch (error) {
        console.error(`[BackupCoverage] Could not check device ${id}:`, error);
        captureException(error, undefined, { errorId: 'backup-coverage-check-failed', deviceId: id });
      }
    }
    if (page.length < PAGE_SIZE) return;
    after = page[page.length - 1]!.id;
  }
}
