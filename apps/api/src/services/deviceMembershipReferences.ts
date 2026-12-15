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
 * rule cannot reference a group (partnerGroupFilterRefusal), and an
 * organization group needs no lock beyond the organization's export lock,
 * which the write phase takes next; so the lock order of the job is unchanged.
 */
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import { orderByGroupReferences, type CandidateGroup, type DeviceMembershipPlan } from './deviceMembershipDiff';
import { collectGroupRefs } from './groupFilterRefCollect';
import { MAX_DEPENDENT_GROUP_WALK, referencingGroups } from './groupFilterRefs';

/**
 * A rule with a `groupId` condition at any depth: a superset of the rules
 * `collectGroupRefs` finds references in, which then decides.
 */
const REFERENCES_A_GROUP_SQL = sql`jsonb_path_exists(${deviceGroups.filterConditions}, 'lax $.** ? (@.field == "groupId")')`;

/**
 * The organization's dynamic groups that reference, directly or through other
 * groups, a group the plan writes or defers, walked outward from those groups
 * (nearest first, cycles visited once) up to MAX_DEPENDENT_GROUP_WALK groups,
 * the bound a save uses for the referencing groups it re-evaluates.
 */
async function referencingGroupsOf(plan: DeviceMembershipPlan): Promise<{ reached: string[]; rows: Map<string, CandidateGroup>; more: boolean }> {
  const rows = await db.select({
    id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, type: deviceGroups.type,
    siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions, filterRevision: deviceGroups.filterRevision,
  }).from(deviceGroups).where(and(
    eq(deviceGroups.orgId, plan.device.orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions),
    REFERENCES_A_GROUP_SQL,
  ));
  const rules = new Map(rows.filter((row) => isFilterConditionGroup(row.filterConditions)).map((row) => [row.id, row]));
  const referencedBy = referencingGroups(new Map([...rules.values()].map((row) => [row.id, collectGroupRefs(row.filterConditions)])));
  const seen = new Set([...plan.differing, ...plan.deferred]);
  const queue = [...seen];
  const reached: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    for (const next of referencedBy.get(queue[i]!) ?? []) {
      if (seen.has(next)) continue;
      if (reached.length === MAX_DEPENDENT_GROUP_WALK) return { reached, rows: rules, more: true };
      seen.add(next);
      reached.push(next);
      queue.push(next);
    }
  }
  return { reached, rows: rules, more: false };
}

/**
 * The plan with every group from referencingGroupsOf deferred: added to the
 * plan when it was not a candidate, and moved from the evaluated groups to the
 * deferred ones when it was (its answer was read before a membership it reads
 * was written). Call it only for a plan that changes membership; one read of
 * the organization's referencing rules, no lock.
 */
export async function deferReferencingGroups(plan: DeviceMembershipPlan): Promise<DeviceMembershipPlan> {
  const { reached, rows, more } = await referencingGroupsOf(plan);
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
