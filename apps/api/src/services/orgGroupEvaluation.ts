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
 */
import { eq, sql } from 'drizzle-orm';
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
}

const NOTHING = { added: 0, removed: 0 } as const;

export async function evaluateOrgGroupUnderRowLock(groupId: string): Promise<OrgGroupWholeEvaluation> {
  if (hasDbAccessContext()) throw new Error('org group evaluation requires no ambient DB context');
  return runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<OrgGroupWholeEvaluation> => {
    const [locked] = await lockGroupRows([groupId]);
    if (!locked) return { status: 'gone', orgId: null, ...NOTHING };
    const [group] = await db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId, type: deviceGroups.type, filterConditions: deviceGroups.filterConditions })
      .from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1);
    if (!group || group.orgId === null) return { status: 'gone', orgId: null, ...NOTHING };
    if (group.type !== 'dynamic' || group.filterConditions === null || group.filterConditions === undefined) {
      return { status: 'no_rule', orgId: group.orgId, ...NOTHING };
    }
    if (!hasEvaluableRule(group.type, group.filterConditions)) {
      // Nothing to evaluate, and the group reads `current` (C2). Bring its
      // evaluated revision up to its rule revision so the producers that look
      // for groups behind on their revision stop queueing it.
      console.warn(`[OrgGroupEvaluation] group ${group.id} has a stored rule that is not a rule; not evaluated`);
      await db.update(deviceGroups)
        .set({ evaluatedRevision: sql`greatest(${deviceGroups.evaluatedRevision}, ${deviceGroups.filterRevision})` })
        .where(eq(deviceGroups.id, group.id));
      return { status: 'unreadable_rule', orgId: group.orgId, ...NOTHING };
    }
    const summary = await evaluateGroupMembership(group.id);
    return { status: 'evaluated', orgId: group.orgId, added: summary.added, removed: summary.removed };
  }, 'orgGroupEvaluation.evaluate'));
}

/** The org's dynamic groups whose rules reference `groupId` directly, in id order. */
export async function orgGroupsReferencing(orgId: string, groupId: string): Promise<string[]> {
  const rules = await runOutsideDbContext(() => withSystemDbAccessContext(() => readOrgRuleGroups(orgId), 'orgGroupEvaluation.referencing'));
  return [...groupReferenceGraph(rules)]
    .filter(([id, refs]) => id !== groupId && refs.has(groupId))
    .map(([id]) => id)
    .sort();
}
