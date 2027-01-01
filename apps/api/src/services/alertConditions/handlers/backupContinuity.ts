import { laterCheckpointSql, unpromotedPartSql } from '../../backupSeedProtection';
/**
 * Backup continuity condition handler (#5291 W04).
 *
 * Evidence source is `backupJobs` only (`db/schema/backup.ts`), never the
 * `backupSlaWorker`/`backup_sla_events` state — that worker writes on its own
 * cadence, and evaluating a monitor against it would make this evaluation
 * depend on another worker's schedule rather than on the raw job history.
 *
 * `backup_status` (pgEnum) is 'pending' | 'running' | 'completed' | 'failed' |
 * 'cancelled' | 'partial' | 'completed_with_errors' | 'checkpointed'.
 * A checkpoint is seeding in progress. Success is 'completed' or
 * 'completed_with_errors' (#5396: a restore point that had file failures under
 * the partial threshold — it has its own `completed_with_errors` check so an
 * operator can choose to page on it). 'partial' is treated as a non-success
 * here (it is NOT counted as a "successful backup" for the
 * no_successful_backup check, and it is also NOT counted as a "failure" for
 * consecutive_failures; see below).
 */
import { intentionalSeedStop } from '../../backupSeedOutcome';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../db';
import { backupJobs, devices } from '../../../db/schema';
import { resolveBackupConfigForDevice } from '../../featureConfigResolver';
import type { ConditionHandler } from '../registry';
import type { ConditionResult } from '../types';

export interface BackupContinuityCondition {
  type: 'backup_continuity';
  check: 'no_successful_backup' | 'consecutive_failures' | 'completed_with_errors';
  maxAgeHours?: number;
  failureCount?: number;
}

const MS_PER_HOUR = 60 * 60 * 1000;

const BACKUP_CONTINUITY_CHECKS = ['no_successful_backup', 'consecutive_failures', 'completed_with_errors'] as const;

// Statuses that count as "a backup succeeded" for the age and streak checks.
// completed_with_errors (#5396) produced a restore point; its file failures are
// surfaced by its own check, not by pretending no backup happened.
const SUCCESS_STATUSES: ReadonlySet<string> = new Set(['completed', 'completed_with_errors']);

/**
 * Hours a device without any backup job has been covered by a backup schedule,
 * or null when it is not: no backup policy, no destination, or a policy without
 * a schedule (#13899). Counted from the later of the policy and the enrollment,
 * so a device that was just added has the whole threshold for its first backup.
 */
async function hoursCoveredWithoutBackup(deviceId: string): Promise<number | null> {
  const policy = await resolveBackupConfigForDevice(deviceId);
  const schedule = policy?.settings?.schedule as Record<string, unknown> | null | undefined;
  if (!policy?.configId || typeof schedule?.frequency !== 'string' || typeof schedule.time !== 'string') return null;
  const [device] = await db
    .select({ enrolledAt: devices.enrolledAt })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (!device) return null;
  const since = Math.max(policy.coveredSince.getTime(), device.enrolledAt.getTime());
  return Math.floor((Date.now() - since) / MS_PER_HOUR);
}

// How many of the newest jobs to pull per evaluation. Both checks only ever
// need to walk back through a handful of recent jobs (consecutive_failures
// caps failureCount at 50 in the authoring schema; no_successful_backup only
// needs the single newest 'completed' row), so 20 comfortably covers the
// common case without an unbounded scan. floor at 20 even when
// failureCount is small so a device with lots of short-lived retries still
// has enough history to distinguish "all failed" from "ran out of rows".
function jobLimit(cond: BackupContinuityCondition): number {
  return Math.max(cond.failureCount ?? 1, 20);
}

export const backupContinuityHandler: ConditionHandler = {
  type: 'backup_continuity',

  async evaluate(condition: unknown, deviceId: string): Promise<ConditionResult> {
    const cond = condition as BackupContinuityCondition;
    const byTime = sql`COALESCE(${backupJobs.completedAt}, ${backupJobs.startedAt}) DESC`;
    // Give the age check a stable first row even when two jobs finish together.
    const order = cond.check === 'no_successful_backup' ? sql`${byTime}, ${backupJobs.id} DESC` : byTime;

    const jobs = await db
      .select({
        status: backupJobs.status,
        startedAt: backupJobs.startedAt,
        completedAt: backupJobs.completedAt,
      })
      .from(backupJobs)
      .where(and(eq(backupJobs.deviceId, deviceId), sql`NOT ${intentionalSeedStop()}`,
        cond.check === 'no_successful_backup' ? sql`NOT ${laterCheckpointSql()} AND NOT ${unpromotedPartSql()}` : undefined))
      .orderBy(order)
      .limit(jobLimit(cond));

    // A device without any backup job is a breach of the age check only when a
    // backup schedule has covered it for longer than the threshold (#13899). A
    // fleet-wide monitor must not page someone at 3am for a device that was
    // simply never set up to back up.
    if (jobs.length === 0) {
      // Only deliberate seed stops so far: backups are configured, and none
      // has succeeded.
      if (cond.check === 'no_successful_backup') {
        const [stopped] = await db
          .select({ id: backupJobs.id })
          .from(backupJobs)
          .where(eq(backupJobs.deviceId, deviceId))
          .orderBy(sql`COALESCE(${backupJobs.completedAt}, ${backupJobs.startedAt}) DESC`)
          .limit(1);
        if (stopped) {
          return { passed: true, description: 'No successful backup found: every backup so far was deferred or stopped' };
        }
        const maxAgeHours = cond.maxAgeHours ?? 24;
        const coveredHours = await hoursCoveredWithoutBackup(deviceId);
        if (coveredHours !== null) {
          const passed = coveredHours > maxAgeHours;
          return {
            passed,
            description: passed
              ? `No backup has run although a backup schedule has covered this device for ${coveredHours}h (threshold: ${maxAgeHours}h)`
              : `No backup has run yet; a backup schedule has covered this device for ${coveredHours}h`,
            actualValue: coveredHours,
          };
        }
      }
      return { passed: false, description: 'No backup jobs found for this device (no backup configured)' };
    }

    if (cond.check === 'no_successful_backup') {
      const maxAgeHours = cond.maxAgeHours ?? 24;
      const lastSuccess = jobs.find((j) => SUCCESS_STATUSES.has(j.status));

      if (!lastSuccess) {
        // Jobs exist but none succeeded — distinct from "never backed up".
        return {
          passed: true,
          description: `No successful backup found among ${jobs.length} recent job(s)`,
        };
      }

      const successAt = lastSuccess.completedAt ?? lastSuccess.startedAt;
      if (!successAt) {
        // Defensive: a 'completed' job with neither timestamp has no age to
        // measure — don't fire on data we can't interpret.
        return { passed: false, description: 'Last successful backup has no timestamp' };
      }

      const ageHours = Math.floor((Date.now() - new Date(successAt).getTime()) / MS_PER_HOUR);
      const passed = ageHours > maxAgeHours;
      return {
        passed,
        description: passed
          ? `Last successful backup was ${ageHours}h ago (threshold: ${maxAgeHours}h)`
          : `Last successful backup was ${ageHours}h ago`,
        actualValue: ageHours,
      };
    }

    if (cond.check === 'completed_with_errors') {
      // Judged on the newest TERMINAL run only: an in-flight retry has no
      // outcome yet, and a cancelled run is a deliberate stop, not evidence
      // either way. Failed/partial newest runs are owned by the other checks.
      const latest = jobs.find(
        (j) => j.status !== 'running' && j.status !== 'pending' && j.status !== 'cancelled' && j.status !== 'checkpointed'
      );
      const passed = latest?.status === 'completed_with_errors';
      return {
        passed,
        description: passed
          ? 'Latest backup completed with file errors (one or more files were not backed up)'
          : `Latest backup status: ${latest?.status ?? 'none'}`,
      };
    }

    // An out-of-enum `check` must not fall through into the counting branch
    // below and be answered as if it had said 'consecutive_failures'. Reachable
    // only from a stored condition that diverged from what validate() allowed
    // (a manual DB edit, or a row written by an older validator), so it is an
    // anomaly worth naming rather than a silent non-breach.
    if (cond.check !== 'consecutive_failures') {
      return { passed: false, description: `Unknown backup continuity check: ${String(cond.check)}` };
    }

    // consecutive_failures: walk newest-first, counting only terminal
    // outcomes. A 'failed' job counts as a failure. 'cancelled' and 'partial'
    // are neither a failure nor a success — they neither reset the streak
    // nor extend it, so they're skipped entirely when counting. A 'running'
    // or 'pending' job is still in-flight (no terminal outcome yet) and is
    // likewise skipped rather than treated as a failure or as resetting the
    // streak, so an in-progress retry never masks a genuine failure streak.
    const failureCount = cond.failureCount ?? 1;
    let consecutive = 0;
    for (const job of jobs) {
      if (SUCCESS_STATUSES.has(job.status)) break;
      if (job.status === 'failed') {
        consecutive += 1;
        if (consecutive >= failureCount) break;
      }
    }

    const passed = consecutive >= failureCount;
    return {
      passed,
      description: passed
        ? `${consecutive} consecutive backup failure(s) (threshold: ${failureCount})`
        : `${consecutive} consecutive backup failure(s)`,
      actualValue: consecutive,
    };
  },

  validate(condition: unknown, path: string): string[] {
    const errors: string[] = [];
    const c = condition as Record<string, unknown>;

    if (!(BACKUP_CONTINUITY_CHECKS as readonly string[]).includes(c.check as string)) {
      errors.push(`${path}.check: Invalid check`);
    }
    if (c.check === 'no_successful_backup' && (typeof c.maxAgeHours !== 'number' || c.maxAgeHours <= 0)) {
      errors.push(`${path}.maxAgeHours: Must be a positive number`);
    }
    if (c.check === 'consecutive_failures' && (typeof c.failureCount !== 'number' || c.failureCount <= 0)) {
      errors.push(`${path}.failureCount: Must be a positive number`);
    }

    return errors;
  }
};
