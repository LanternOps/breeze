/**
 * A whole-group evaluation of one org-owned dynamic group outside a save: the
 * org-group evaluation queue (`jobs/orgGroupEvaluationJobs.ts`) runs it for
 * Refresh, the sweeps and the one-time stamp of existing groups.
 *
 * One system transaction: the group's row lock first (`lockGroupRows`, the
 * save path's lock), then the evaluation, which writes membership under the
 * org's export lock and stamps the row (`evaluateGroupMembership`). A save of
 * the same group waits on the row, or this waits on the save's; neither takes
 * the row after the export lock. A failure rolls the whole evaluation back and
 * leaves the stamp as it was.
 *
 * When the members changed, the same transaction marks the group as owing its
 * referencing groups a fan-out (`fan_out_owed_at`, #13430): the change and the
 * debt commit together, so a fan-out that fails later, in this attempt or in
 * the software sweep's direct call, stays owed on the row until a caller (a
 * retry, or the time-relative sweep's backstop) completes it and clears it.
 */
import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';
import { hasEvaluableRule } from './deviceGroupFilterShape';
import { lockGroupRows } from './deviceGroupRowLocks';
import { evaluateGroupMembership } from './groupMembership';
import { groupReferenceGraph, readOrgRuleGroups } from './groupFilterRefs';

export interface OrgGroupWholeEvaluation {
  /**
   * `gone`: deleted, or not an org-owned group. `no_rule`: static, or dynamic
   * with no rule. `unreadable_rule`: dynamic with a stored value that is not a
   * rule (`{}`, `false`, `""`): not evaluated, membership untouched.
   */
  status: 'evaluated' | 'gone' | 'no_rule' | 'unreadable_rule';
  orgId: string | null;
  added: number;
  removed: number;
  /**
   * The group's fan-out mark after this evaluation: set now when the members
   * changed, or the mark an earlier evaluation left. Null when nothing is owed.
   */
  fanOutOwedAt: Date | null;
}

const NOTHING = { added: 0, removed: 0, fanOutOwedAt: null } as const;

export async function evaluateOrgGroupUnderRowLock(groupId: string): Promise<OrgGroupWholeEvaluation> {
  if (hasDbAccessContext()) throw new Error('org group evaluation requires no ambient DB context');
  return runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<OrgGroupWholeEvaluation> => {
    const [locked] = await lockGroupRows([groupId]);
    if (!locked) return { status: 'gone', orgId: null, ...NOTHING };
    const [group] = await db.select({
      id: deviceGroups.id, orgId: deviceGroups.orgId, type: deviceGroups.type, filterConditions: deviceGroups.filterConditions,
      fanOutOwedAt: deviceGroups.fanOutOwedAt,
    }).from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1);
    if (!group || group.orgId === null) return { status: 'gone', orgId: null, ...NOTHING };
    // A mark an earlier evaluation left is still owed, whatever this one finds:
    // the referencing groups read the members that evaluation committed.
    const owed = { ...NOTHING, fanOutOwedAt: group.fanOutOwedAt ?? null };
    if (group.type !== 'dynamic' || group.filterConditions === null || group.filterConditions === undefined) {
      return { status: 'no_rule', orgId: group.orgId, ...owed };
    }
    if (!hasEvaluableRule(group.type, group.filterConditions)) {
      // Nothing to evaluate, and the group reads `current` (C2). Bring its
      // evaluated revision up to its rule revision so the producers that look
      // for groups behind on their revision stop queueing it.
      console.warn(`[OrgGroupEvaluation] group ${group.id} has a stored rule that is not a rule; not evaluated`);
      await db.update(deviceGroups)
        .set({ evaluatedRevision: sql`greatest(${deviceGroups.evaluatedRevision}, ${deviceGroups.filterRevision})` })
        .where(eq(deviceGroups.id, group.id));
      return { status: 'unreadable_rule', orgId: group.orgId, ...owed };
    }
    const summary = await evaluateGroupMembership(group.id);
    let fanOutOwedAt = group.fanOutOwedAt ?? null;
    if (summary.added + summary.removed > 0) {
      // Strictly later than the mark it replaces (read under this row lock),
      // so the clear of an older fan-out, which keeps a later mark, cannot
      // erase this one even within the same millisecond.
      fanOutOwedAt = new Date(Math.max(Date.now(), (fanOutOwedAt?.getTime() ?? 0) + 1));
      await db.update(deviceGroups).set({ fanOutOwedAt }).where(eq(deviceGroups.id, group.id));
    }
    return { status: 'evaluated', orgId: group.orgId, added: summary.added, removed: summary.removed, fanOutOwedAt };
  }, 'orgGroupEvaluation.evaluate'));
}

/**
 * Clears the group's fan-out mark once its referencing groups are queued, only
 * if it is still the mark the caller fanned out for: a newer mark (a later
 * evaluation changed the members again) stays for that evaluation's fan-out.
 *
 * Compared at millisecond precision: `mark` is a JS Date read back from the
 * column, which drops the microseconds a mark written by SQL (`now()`) has,
 * so an exact comparison would never match it and the group would be queued
 * by the backstop every run. The column holds UTC wall time (drizzle writes a
 * Date's UTC value), hence `at time zone 'UTC'`.
 */
export async function clearOrgGroupFanOutMark(groupId: string, mark: Date): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(deviceGroups)
    .set({ fanOutOwedAt: null })
    .where(and(eq(deviceGroups.id, groupId),
      sql`date_trunc('milliseconds', ${deviceGroups.fanOutOwedAt}) <= (${mark.toISOString()}::timestamptz at time zone 'UTC')`)),
  'orgGroupEvaluation.clearFanOutMark'));
}

/**
 * Records that an evaluation of the org group failed (#13430), in its own
 * system transaction, after the failed one rolled back. The next evaluation
 * that stamps the group clears it (`evaluateGroupMembership`).
 *
 * Not when an evaluation stamped the group after `attemptStartedAt`: that one
 * succeeded later than this attempt began (a follow-up job that ran while
 * this write waited), and the group's members follow its rule.
 */
export async function recordOrgGroupEvaluationFailure(groupId: string, attemptStartedAt: Date): Promise<void> {
  await runOutsideDbContext(() => withSystemDbAccessContext(() => db.update(deviceGroups)
    .set({ evaluationFailedAt: new Date() })
    .where(and(eq(deviceGroups.id, groupId), isNotNull(deviceGroups.orgId),
      or(isNull(deviceGroups.evaluatedAt), lt(deviceGroups.evaluatedAt, attemptStartedAt)))),
  'orgGroupEvaluation.recordFailure'));
}

/** The org group's fan-out mark, read without the row lock; null when nothing is owed or the group is gone. */
export async function readOrgGroupFanOutMark(groupId: string): Promise<{ orgId: string; fanOutOwedAt: Date } | null> {
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ orgId: deviceGroups.orgId, fanOutOwedAt: deviceGroups.fanOutOwedAt })
    .from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1),
  'orgGroupEvaluation.readFanOutMark'));
  if (!row || row.orgId === null || row.fanOutOwedAt === null) return null;
  return { orgId: row.orgId, fanOutOwedAt: row.fanOutOwedAt };
}

/** The org's dynamic groups whose rules reference `groupId` directly, in id order. */
export async function orgGroupsReferencing(orgId: string, groupId: string): Promise<string[]> {
  const rules = await runOutsideDbContext(() => withSystemDbAccessContext(() => readOrgRuleGroups(orgId), 'orgGroupEvaluation.referencing'));
  return [...groupReferenceGraph(rules)]
    .filter(([id, refs]) => id !== groupId && refs.has(groupId))
    .map(([id]) => id)
    .sort();
}
