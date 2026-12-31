/**
 * The waiting time before an automatic uninstall, for each title on its own
 * (#15435). Pure: the compliance pass, the remediation job and the check at
 * delivery ask it, each on the times it has just read.
 *
 * The wait runs from the latest of the starts: the denial's `since`, the
 * finding, the moment the policy came into force on the device, and the start
 * of a newer denial that was taken away (`waitsSince`). One that is not known
 * is not counted. A damaged one counts as now, and so does one that lies ahead
 * of this server's clock, so neither makes a removal earlier.
 */
import type { SoftwarePolicyViolation } from '../db/schema';

const HOUR_MS = 3_600_000;

export interface RemovalWait {
  gracePeriodHours: number;
  /** When the policy came into force on the device; null when that is not known. */
  inForceSince: Date | null;
}

/** The latest of the rule's `since`, the finding's `detectedAt` and `inForceSince`, plus the grace period. */
export function removalDueAt(violation: SoftwarePolicyViolation, wait: RemovalWait, now: Date = new Date()): Date {
  const starts = [violation.rule?.since, violation.waitsSince, wait.inForceSince]
    .filter((start) => start !== undefined && start !== null)
    .concat(violation.detectedAt)
    .map((start) => {
      const time = start instanceof Date ? start.getTime() : Date.parse(start as string);
      return Number.isNaN(time) ? now.getTime() : Math.min(time, now.getTime());
    });
  return new Date(Math.max(...starts) + wait.gracePeriodHours * HOUR_MS);
}

/** The findings whose own wait is over. Without a grace period that is each of them. */
export function dueForRemoval<V extends SoftwarePolicyViolation>(violations: readonly V[], wait: RemovalWait, now: Date): V[] {
  return violations.filter((violation) => removalDueAt(violation, wait, now).getTime() <= now.getTime());
}

/** The start of the earliest wait among the findings; null without one. */
export function earliestWaitStart(violations: readonly SoftwarePolicyViolation[], inForceSince: Date | null, now: Date): Date | null {
  const starts = violations.map((violation) => removalDueAt(violation, { gracePeriodHours: 0, inForceSince }, now).getTime());
  return starts.length > 0 ? new Date(Math.min(...starts)) : null;
}

/**
 * Whether the wait of one of these due titles ended after the last attempt on
 * the device, and no longer ago than `withinHours`. No attempt was made at such
 * a title yet. Without a waiting time no title comes due after another.
 */
export function cameDueSince(due: readonly SoftwarePolicyViolation[], wait: RemovalWait, lastAttemptAt: Date | null, withinHours: number, now: Date): boolean {
  if (wait.gracePeriodHours === 0 || !lastAttemptAt) return false;
  const after = Math.max(lastAttemptAt.getTime(), now.getTime() - withinHours * HOUR_MS);
  return due.some((violation) => removalDueAt(violation, wait, now).getTime() > after);
}

/**
 * The force of a policy on a device as a compliance pass leaves it, from the
 * stored row (undefined: none yet) and the moment the pass read its devices.
 * `upsertSoftwareComplianceStatuses` writes the same in SQL. A row that was
 * marked after that moment stays out of force: the pass does not know why.
 */
export function forceAfterPass(
  row: { inForceSince: Date | null; outOfForceAt: Date | null } | undefined,
  decidedAt: Date,
): { inForce: boolean; since: Date | null } {
  if (!row) return { inForce: true, since: decidedAt };
  if (!row.outOfForceAt) return { inForce: true, since: row.inForceSince };
  return row.outOfForceAt.getTime() < decidedAt.getTime()
    ? { inForce: true, since: decidedAt }
    : { inForce: false, since: row.inForceSince };
}
