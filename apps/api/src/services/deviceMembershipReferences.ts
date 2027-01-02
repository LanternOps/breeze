/**
 * Groups whose rule references a group whose membership a per-device job
 * changes (#13918).
 *
 * A job picks its candidate groups by the device fields that changed. A group
 * whose rule reads another group's membership ("is a member of group A") reads
 * no device field that changed, yet its answer for the device changes when the
 * job changes the device's membership of A. Once the read phase has found a
 * change, the job adds those groups, transitively, as deferred groups:
 * applyDeviceMembershipPlan evaluates each after the groups it references are
 * written, in reference order.
 *
 * Only the device organization's groups are added. A partner-wide group's
 * rule cannot reference a group (partnerGroupFilterRefusal).
 *
 * Keys (#13917). The job holds the shared (group, device org) key of every
 * field candidate from before its read phase; an org group save holds the
 * exclusive keys of the saved group and of every group that references it,
 * directly or transitively.
 * A group added here must be held the same way, or a save of it can commit
 * between the job's read of its rule and the job's commit, and the job then
 * writes an answer from the replaced rule. The job learns of these groups only
 * after its candidates' keys are held, so it cannot wait for theirs in key
 * order: a save of A holding B's key while it waits for A's would deadlock
 * with it. It therefore only TRIES their keys: a miss means a save holds one
 * (or waits for one), and the job rolls back (ReferencingGroupBusyError). The
 * job then waits for those keys holding nothing else, so for the save to
 * commit, and evaluates the device again (runDeviceGroupReevaluationJob).
 * A save of a reached group that commits between this read and the key is
 * seen by the write phase: under the export lock it reads every planned group
 * again, these included, and when a definition changed it evaluates the
 * deferred groups from those fresh rows, a deleted or re-owned group dropping
 * out (checkPlanUnderLock). A save that starts later waits for the job. No key is
 * taken after the export lock: this runs before the write phase takes it.
 *
 * Load: groupMembership.ts loads this module, and many suites load that with
 * partial mocks of the schema and drizzle, so nothing here reads a schema
 * column, builds SQL or loads a module that does until it is called
 * (deviceMembershipReferences.load.test.ts).
 */
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { acquireGroupOrgMembershipLocks, tryAcquireGroupOrgMembershipLocksShared } from './deviceGroupOwnership';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import { orderByGroupReferences, type CandidateGroup, type DeviceMembershipPlan } from './deviceMembershipDiff';
import { collectGroupRefs, MAX_DEPENDENT_GROUP_WALK, referencingGroups } from './groupFilterRefCollect';

/**
 * A group the job reached through a reference is held exclusively by a
 * writer (an org group save), or a writer waits for it: the job rolls back
 * with nothing written, waits for the keys (waitForReferencingGroupKeys) and
 * evaluates the device again.
 */
export class ReferencingGroupBusyError extends Error {
  constructor(
    public readonly deviceId: string,
    public readonly orgId: string,
    /** Every reached group whose key this job did not hold. */
    public readonly groupIds: readonly string[],
  ) {
    super(`device ${deviceId}: a save holds or waits for the key of a group whose rule references a group `
      + `this job changes (${groupIds.join(', ')}); the device is evaluated again after it`);
    this.name = 'ReferencingGroupBusyError';
  }
}

/**
 * The ReferencingGroupBusyError a job's failure consists of: the error itself,
 * or, for the event bus's AggregateError, its errors merged when every one of
 * them is busy. Null when any other error is among them: that failure goes to
 * the queue as it is, with its own retry and backoff.
 */
export function referencingGroupBusy(error: unknown): ReferencingGroupBusyError | null {
  if (error instanceof ReferencingGroupBusyError) return error;
  if (!(error instanceof AggregateError) || error.errors.length === 0) return null;
  const busy = error.errors.filter((inner): inner is ReferencingGroupBusyError => inner instanceof ReferencingGroupBusyError);
  if (busy.length !== error.errors.length) return null;
  const [first] = busy;
  return new ReferencingGroupBusyError(first!.deviceId, first!.orgId, [...new Set(busy.flatMap((inner) => inner.groupIds))]);
}

/**
 * Waits until no writer holds or waits for the keys `busy` names
 * exclusively, by taking them shared. Call it in a transaction of its own
 * that holds nothing else and commits at once: it then waits behind the save
 * without any lock the save could wait for.
 */
export async function waitForReferencingGroupKeys(busy: ReferencingGroupBusyError): Promise<void> {
  await acquireGroupOrgMembershipLocks(busy.groupIds.map((groupId) => ({ groupId, orgId: busy.orgId })), 'shared');
}

interface ReferenceWalk { reached: string[]; rows: Map<string, CandidateGroup>; more: boolean }

/**
 * The organization's dynamic groups that reference, directly or through other
 * groups, a group the plan writes or defers, walked outward from those groups
 * (nearest first, cycles visited once) up to MAX_DEPENDENT_GROUP_WALK groups,
 * the bound a save uses for the referencing groups it re-evaluates; plus the
 * changed candidates whose rule references one of the groups reached.
 */
async function walkReferencingGroups(plan: DeviceMembershipPlan): Promise<ReferenceWalk> {
  // A rule with a `groupId` condition at any depth: a superset of the rules
  // collectGroupRefs finds references in, which then decides.
  const rows = await db.select({
    id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, type: deviceGroups.type,
    siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions, filterRevision: deviceGroups.filterRevision,
  }).from(deviceGroups).where(and(
    eq(deviceGroups.orgId, plan.device.orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions),
    sql`jsonb_path_exists(${deviceGroups.filterConditions}, 'lax $.** ? (@.field == "groupId")')`,
  ));
  const rules = new Map(rows.filter((row) => isFilterConditionGroup(row.filterConditions)).map((row) => [row.id, row]));
  const referencedBy = referencingGroups(new Map([...rules.values()].map((row) => [row.id, collectGroupRefs(row.filterConditions)])));
  const starts = [...plan.differing, ...plan.deferred];
  const seen = new Set(starts);
  const queue = [...starts];
  const reached: string[] = [];
  // A candidate whose answer changed in the read phase and whose rule
  // references a group this walk reaches read that group's membership before
  // it is written, so it is deferred too (`moved`) and evaluated after it.
  // Its key is already held, the groups that reference it are already walked
  // (it was a start), and it does not count toward the bound: it is evaluated
  // either way. A changed candidate referencing another start was already
  // deferred by the read phase, which places it after that start, except in
  // a stored cycle among candidates, where the read phase's order stands.
  // Past the bound no group is added, but every group already reached is
  // still scanned for such candidates: it is deferred either way.
  const changed = new Set(plan.differing);
  const moved: string[] = [];
  let more = false;
  for (let i = 0; i < queue.length; i++) {
    const fromStart = i < starts.length;
    for (const next of referencedBy.get(queue[i]!) ?? []) {
      if (!fromStart && changed.delete(next)) {
        moved.push(next);
        continue;
      }
      if (seen.has(next)) continue;
      if (reached.length === MAX_DEPENDENT_GROUP_WALK) {
        more = true;
        continue;
      }
      seen.add(next);
      reached.push(next);
      queue.push(next);
    }
  }
  return { reached: [...reached, ...moved], rows: rules, more };
}

/**
 * The walk, with the shared key of every group it reaches that is not one of
 * the plan's groups (the job's candidates, whose keys it already holds): one
 * key statement, only when there is such a group.
 */
async function walkUnderKeys(plan: DeviceMembershipPlan): Promise<ReferenceWalk> {
  const walk = await walkReferencingGroups(plan);
  const held = new Set(plan.groups.map((group) => group.id));
  const missing = walk.reached.filter((id) => !held.has(id));
  if (missing.length === 0) return walk;
  const locked = await tryAcquireGroupOrgMembershipLocksShared(missing.map((groupId) => ({ groupId, orgId: plan.device.orgId })));
  if (!locked) throw new ReferencingGroupBusyError(plan.device.id, plan.device.orgId, missing);
  return walk;
}

/**
 * The plan with every group from the walk deferred: added to the plan when it
 * was not a candidate, and moved from the evaluated groups to the deferred
 * ones when it was (its answer was read before a membership it reads was
 * written). Call it only for a plan that changes membership, before the write
 * phase. Throws ReferencingGroupBusyError when a save holds (or waits for) the
 * key of a group it reaches.
 */
export async function deferReferencingGroups(plan: DeviceMembershipPlan): Promise<DeviceMembershipPlan> {
  const { reached, rows, more } = await walkUnderKeys(plan);
  if (more) {
    console.warn(`[groupMembership] device ${plan.device.id} (org ${plan.device.orgId}): more than ${MAX_DEPENDENT_GROUP_WALK} `
      + `groups reference groups whose membership this job changes; the nearest ${MAX_DEPENDENT_GROUP_WALK} are re-evaluated, `
      + 'the rest on their next evaluation for the device');
  }
  if (reached.length === 0) return plan;
  const planned = new Set(plan.groups.map((g) => g.id));
  const reachedIds = new Set(reached);
  const groups = orderByGroupReferences([...plan.groups, ...reached.filter((id) => !planned.has(id)).map((id) => rows.get(id)!)]);
  const deferred = new Set([...plan.deferred, ...reached]);
  const desired = new Map([...plan.desired].filter(([id]) => !reachedIds.has(id)));
  return {
    ...plan,
    groups,
    desired,
    deferred: groups.filter((g) => deferred.has(g.id)).map((g) => g.id),
    differing: plan.differing.filter((id) => !reachedIds.has(id)),
    evaluatedGroups: desired.size,
  };
}
