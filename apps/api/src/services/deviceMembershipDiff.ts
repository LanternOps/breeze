/**
 * One device's dynamic group memberships, in phases (#13870).
 *
 * A per-device re-evaluation job used to take its organization's partner-export
 * lock at the first group whose result changed and keep it through every later
 * group's filter query. Jobs of one organization therefore ran one at a time.
 * Here the job computes the desired membership of every candidate group first
 * (the read phase: filter queries and one membership read, no export lock, no
 * write), then takes the export lock, rechecks what the plan was computed from,
 * and applies the whole desired state in a few set-based statements.
 *
 * This module never imports groupMembership.ts; groupMembership.ts re-exports
 * what its other callers use from here.
 */
import { and, eq, inArray, or } from 'drizzle-orm';
import { db, runAfterDbContextCommit } from '../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog, organizations } from '../db/schema';
import { deviceMatchesFilter } from './filterEngine';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import { collectGroupRefs } from './groupFilterRefs';
import { isHiddenOrgType } from './unassignedPool/visibility';
import { schedulePeripheralPolicyDevice } from '../jobs/peripheralJobs';

/**
 * Removed (decommissioned) devices are never members of a dynamic group
 * (#9933): membership feeds policy and patch targeting, and /devices hides
 * them. Passed to EVERY filter evaluation of group membership — the whole-group
 * resolver, its single-device billing twin, and the per-device evaluator — so
 * the three cannot drift (groupMembership.parity.integration.test.ts).
 * Decommission and restore enqueue a re-evaluation (services/deviceDecommission.ts,
 * services/deviceLifecycle.ts), which is what drops and re-adds the rows.
 * Pinned and static rows are explicit admin choices and are kept as they are.
 */
export const GROUP_FILTER_SCOPE = { excludeDecommissioned: true } as const;

export async function schedulePeripheralMembershipChanges(
  deviceIds: readonly string[],
  reason: 'dynamic_membership_changed' | 'manual_membership_changed' | 'membership_pin_changed',
): Promise<void> {
  const ids = [...new Set(deviceIds)];
  runAfterDbContextCommit(`groupMembership.${reason}`, async () => {
    for (let offset = 0; offset < ids.length; offset += 100) {
      await Promise.all(ids.slice(offset, offset + 100).map(async (deviceId) => {
        try {
          await schedulePeripheralPolicyDevice(deviceId, reason);
        } catch (error) {
          console.error(`[groupMembership] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
        }
      }));
    }
  });
}

export type EvaluationDevice = { id: string; orgId: string; siteId: string | null; partnerId: string; orgType: string };

export async function readEvaluationDevice(deviceId: string): Promise<EvaluationDevice | undefined> {
  const [device] = await db.select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId,
    partnerId: organizations.partnerId, orgType: organizations.type })
    .from(devices).innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(eq(devices.id, deviceId)).limit(1);
  return device;
}

/** Quick Support and holding-org devices never join a partner-wide group. */
export function canJoinPartnerGroups(device: EvaluationDevice): boolean {
  return !isHiddenOrgType(device.orgType);
}

export function ownsDevice(group: Pick<typeof deviceGroups.$inferSelect, 'orgId' | 'partnerId'>, device: EvaluationDevice): boolean {
  return group.orgId !== null ? group.orgId === device.orgId
    : group.partnerId === device.partnerId && canJoinPartnerGroups(device);
}

export type CandidateGroup = Pick<typeof deviceGroups.$inferSelect,
  'id' | 'orgId' | 'partnerId' | 'type' | 'siteId' | 'filterConditions' | 'filterRevision'>;

/**
 * What a candidate group's membership row for the device should be:
 * - `match`: a row (added if absent);
 * - `miss`: no row unless it is pinned;
 * - `outside_site`: no row, pinned or not (the group's site is its boundary).
 */
export type DesiredMembership = 'match' | 'miss' | 'outside_site';

export interface DeviceMembershipPlan {
  device: EvaluationDevice;
  /** Every candidate, in reference order; the recheck compares these rows. */
  groups: CandidateGroup[];
  /** Non-deferred groups whose filter was evaluated. */
  desired: Map<string, DesiredMembership>;
  /** Groups whose rule references a candidate whose membership changes; in reference order. */
  deferred: string[];
  /** Some non-deferred group's desired state differs from its current row. */
  changed: boolean;
  evaluatedGroups: number;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The candidate groups each group's rule references (`groupId` conditions), self excluded. */
function candidateRefs(groups: readonly CandidateGroup[]): Map<string, Set<string>> {
  const ids = new Set(groups.map((g) => g.id));
  return new Map(groups.map((g) => [g.id,
    new Set([...collectGroupRefs(g.filterConditions)].filter((ref) => ref !== g.id && ids.has(ref)))]));
}

/**
 * A group comes after every candidate group its rule references, so its
 * filter reads the referenced group's membership after that membership is
 * settled. Unrelated groups keep id order; a stored cycle (saves refuse new
 * ones) is broken at its lowest id.
 */
export function orderByGroupReferences(groups: readonly CandidateGroup[]): CandidateGroup[] {
  const refs = candidateRefs(groups);
  const remaining = [...groups].sort(byId);
  const placed = new Set<string>();
  const ordered: CandidateGroup[] = [];
  while (remaining.length > 0) {
    let index = remaining.findIndex((g) => [...refs.get(g.id)!].every((ref) => placed.has(ref)));
    if (index < 0) index = 0;
    const [next] = remaining.splice(index, 1);
    ordered.push(next!);
    placed.add(next!.id);
  }
  return ordered;
}

function differsFromRow(desired: DesiredMembership, row: { isPinned: boolean } | undefined): boolean {
  if (desired === 'match') return row === undefined;
  if (desired === 'miss') return row !== undefined && !row.isPinned;
  return row !== undefined;
}

function evaluationFailure(failures: unknown[], groupCount: number, deviceId: string): AggregateError {
  return new AggregateError(failures,
    `device.created: ${failures.length} of ${groupCount} dynamic group evaluations failed for device ${deviceId}`);
}

/**
 * The read phase. Evaluates every candidate's filter for the device and reads
 * the device's membership rows for all of them in one query. Takes no lock
 * and writes nothing, so it can run while other jobs of the organization hold
 * the export lock. A group whose rule references a candidate whose membership
 * changes (or is itself deferred) is deferred: its answer is read again after
 * that membership is written.
 *
 * `collectFailures` (device.created) evaluates every group and then throws one
 * AggregateError; otherwise the first filter error is thrown.
 */
export async function planDeviceMembershipChanges(
  device: EvaluationDevice,
  groups: readonly CandidateGroup[],
  opts: { collectFailures: boolean },
): Promise<DeviceMembershipPlan> {
  const ordered = orderByGroupReferences(groups);
  const plan: DeviceMembershipPlan = { device, groups: ordered, desired: new Map(), deferred: [], changed: false, evaluatedGroups: 0 };
  if (ordered.length === 0) return plan;
  const rows = await db.select({ groupId: deviceGroupMemberships.groupId, isPinned: deviceGroupMemberships.isPinned })
    .from(deviceGroupMemberships)
    .where(and(
      eq(deviceGroupMemberships.deviceId, device.id),
      eq(deviceGroupMemberships.orgId, device.orgId),
      inArray(deviceGroupMemberships.groupId, ordered.map((g) => g.id)),
    ));
  const current = new Map(rows.map((row) => [row.groupId, row]));
  const refs = candidateRefs(ordered);
  const unsettled = new Set<string>();
  const failures: unknown[] = [];
  for (const group of ordered) {
    if ([...refs.get(group.id)!].some((ref) => unsettled.has(ref))) {
      plan.deferred.push(group.id);
      unsettled.add(group.id);
      continue;
    }
    if (!isFilterConditionGroup(group.filterConditions)) continue;
    let desired: DesiredMembership;
    if (group.siteId !== null && device.siteId !== group.siteId) {
      desired = 'outside_site';
    } else {
      try {
        desired = await deviceMatchesFilter(device.id, group.filterConditions, GROUP_FILTER_SCOPE) ? 'match' : 'miss';
      } catch (error) {
        if (!opts.collectFailures) throw error;
        console.error(`Failed to evaluate membership for group ${group.id}:`, error);
        failures.push(error);
        continue;
      }
    }
    plan.desired.set(group.id, desired);
    plan.evaluatedGroups++;
    if (differsFromRow(desired, current.get(group.id))) {
      plan.changed = true;
      unsettled.add(group.id);
    }
  }
  if (failures.length > 0) throw evaluationFailure(failures, ordered.length, device.id);
  return plan;
}

/** Group ids whose membership row this job inserted or deleted, from RETURNING. */
export interface AppliedMembership { added: string[]; removed: string[] }

/**
 * Writes the complete desired state of the given groups for the device: one
 * DELETE and one INSERT, each skipped when its id list is empty. The caller
 * holds the device organization's export lock.
 *
 * The statements carry the add/keep/remove rule themselves, so a row another
 * writer added, pinned, unpinned or removed since the read phase is handled
 * without reading it again: an existing row is not inserted twice, a pinned
 * row inside the group's site is kept, and a row outside it is removed pinned
 * or not. RETURNING names exactly the rows this call changed.
 */
export async function applyDesiredMemberships(
  device: EvaluationDevice,
  desired: ReadonlyMap<string, DesiredMembership>,
): Promise<AppliedMembership> {
  const ids = (state: DesiredMembership) => [...desired].filter(([, value]) => value === state).map(([id]) => id);
  const match = ids('match');
  const miss = ids('miss');
  const outsideSite = ids('outside_site');
  const removed: string[] = [];
  const added: string[] = [];
  if (miss.length > 0 || outsideSite.length > 0) {
    const deleted = await db.delete(deviceGroupMemberships).where(and(
      eq(deviceGroupMemberships.deviceId, device.id),
      eq(deviceGroupMemberships.orgId, device.orgId),
      or(
        miss.length > 0
          ? and(inArray(deviceGroupMemberships.groupId, miss), eq(deviceGroupMemberships.isPinned, false)) : undefined,
        outsideSite.length > 0 ? inArray(deviceGroupMemberships.groupId, outsideSite) : undefined,
      ),
    )).returning({ groupId: deviceGroupMemberships.groupId });
    removed.push(...deleted.map((row) => row.groupId));
  }
  if (match.length > 0) {
    const inserted = await db.insert(deviceGroupMemberships)
      .values(match.map((groupId) => ({ groupId, deviceId: device.id, orgId: device.orgId, addedBy: 'dynamic_rule' as const })))
      .onConflictDoNothing()
      .returning({ groupId: deviceGroupMemberships.groupId });
    added.push(...inserted.map((row) => row.groupId));
  }
  return { added, removed };
}

/**
 * One group_membership_log insert for every row the job changed, then one
 * peripheral reconciliation request for the device, which starts only after
 * the job's transaction commits and is dropped if it rolls back.
 */
export async function logAndScheduleMembershipChanges(
  device: EvaluationDevice,
  applied: AppliedMembership,
): Promise<void> {
  if (applied.added.length === 0 && applied.removed.length === 0) return;
  await db.insert(groupMembershipLog).values([
    ...applied.added.map((groupId) => ({ groupId, deviceId: device.id, orgId: device.orgId, action: 'added' as const, reason: 'filter_match' as const })),
    ...applied.removed.map((groupId) => ({ groupId, deviceId: device.id, orgId: device.orgId, action: 'removed' as const, reason: 'filter_unmatch' as const })),
  ]);
  await schedulePeripheralMembershipChanges([device.id], 'dynamic_membership_changed');
}
