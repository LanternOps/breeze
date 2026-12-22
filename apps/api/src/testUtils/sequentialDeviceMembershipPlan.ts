/**
 * A device's read phase evaluated one candidate group at a time, in reference
 * order: the reference the batched planDeviceMembershipChanges (#13870) must
 * equal, plan for plan and error for error. Used by deviceMembershipDiff.test.ts
 * (generated inputs) and groupMembership.parity.integration.test.ts (real
 * Postgres). `matches` answers one filter; `current` is the device's rows.
 */
import {
  orderByGroupReferences,
  type CandidateGroup,
  type DesiredMembership,
  type DeviceMembershipPlan,
  type EvaluationDevice,
} from '../services/deviceMembershipDiff';
import { collectGroupRefs } from '../services/groupFilterRefCollect';
import { isFilterConditionGroup } from '../services/deviceGroupFilterShape';

export async function sequentialDeviceMembershipPlan(
  device: EvaluationDevice,
  groups: readonly CandidateGroup[],
  current: ReadonlyMap<string, { isPinned: boolean }>,
  opts: { collectFailures: boolean; pending?: ReadonlySet<string> },
  matches: (deviceId: string, filter: never) => Promise<unknown>,
): Promise<DeviceMembershipPlan> {
  const ordered = orderByGroupReferences(groups);
  const plan: DeviceMembershipPlan = {
    device, groups: ordered, desired: new Map(), deferred: [], differing: [], changed: false, evaluatedGroups: 0,
  };
  if (ordered.length === 0) return plan;
  const unsettled = new Set<string>(opts.pending);
  const failures: unknown[] = [];
  const differs = (desired: DesiredMembership, row: { isPinned: boolean } | undefined) =>
    desired === 'match' ? row === undefined : desired === 'miss' ? row !== undefined && !row.isPinned : row !== undefined;
  for (const g of ordered) {
    if ([...collectGroupRefs(g.filterConditions)].some((ref) => ref !== g.id && unsettled.has(ref))) {
      plan.deferred.push(g.id);
      unsettled.add(g.id);
      continue;
    }
    if (!isFilterConditionGroup(g.filterConditions)) continue;
    let desired: DesiredMembership;
    if (g.siteId !== null && device.siteId !== g.siteId) {
      desired = 'outside_site';
    } else {
      try {
        desired = await matches(device.id, g.filterConditions as never) ? 'match' : 'miss';
      } catch (error) {
        if (!opts.collectFailures) throw error;
        failures.push(error);
        continue;
      }
    }
    plan.desired.set(g.id, desired);
    plan.evaluatedGroups++;
    if (differs(desired, current.get(g.id))) {
      plan.differing.push(g.id);
      plan.changed = true;
      unsettled.add(g.id);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `device.created: ${failures.length} of ${ordered.length} dynamic group evaluations failed for device ${device.id}`);
  }
  return plan;
}
