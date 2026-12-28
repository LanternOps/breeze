/**
 * One device's dynamic group memberships, in phases (#13870).
 *
 * A per-device re-evaluation job computes the desired membership of every
 * candidate group first (the read phase: filter queries and one membership
 * read, no export lock, no write). It then takes the organization's
 * partner-export lock, rechecks what the plan was computed from, and applies
 * the whole desired state in a few set-based statements, so jobs of one
 * organization overlap their read phases.
 *
 * This module never imports groupMembership.ts; groupMembership.ts re-exports
 * what its other callers use from here.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { db, runAfterDbContextCommit } from '../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog, organizations } from '../db/schema';
import { deviceMatchesFilters, type FilterConditionGroup } from './filterEngine';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import { collectGroupRefs } from './groupFilterRefCollect';
import { acquireMembershipExportOrgLock } from './deviceGroupOwnership';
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
export const GROUP_FILTER_SCOPE = { excludeDecommissioned: true, machineSoftwareOnly: true } as const;

/**
 * Advisory class of the per-device re-evaluation lock. Fixed class ids in
 * use: 118001, 1000200, 1000201, 1000202, 1000257, 1000258, 1000301, 1000302.
 */
export const DEVICE_REEVALUATION_LOCK_CLASS = 1000401;

/**
 * Jobs for one device take this key first, holding nothing else, so a newer
 * job reads the device only after an older one has committed its writes. It
 * is a transaction lock: the caller runs inside the job's transaction. The
 * class id is a literal in the statement so pg_stat_activity names the wait.
 */
export async function acquireDeviceReevaluationLock(deviceId: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(String(DEVICE_REEVALUATION_LOCK_CLASS))}, hashtext(${deviceId}::text))`);
}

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
  /** Non-deferred groups whose desired state differs from the device's current row. */
  differing: string[];
  /** `differing` is not empty. */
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
 * Filters are evaluated a reference tier at a time, each tier in one
 * deviceMatchesFilters call (#13870). Tier 0 is every group that references
 * no candidate placed before it in reference order; any other group is one
 * tier after the highest-tier candidate it references among those placed
 * before it. A group's deferral depends only on those earlier candidates and
 * on `pending`, so deciding it after their tiers gives the same plan as
 * evaluating one group at a time in reference order.
 *
 * `collectFailures` (device.created) evaluates every group and then throws one
 * AggregateError; otherwise the error of the first failing group in reference
 * order is thrown, and evaluation stops once no group left to evaluate comes
 * before that group. `pending` names groups outside `groups` whose membership is
 * not yet written; a group whose rule references one of them is deferred too.
 */
export async function planDeviceMembershipChanges(
  device: EvaluationDevice,
  groups: readonly CandidateGroup[],
  opts: { collectFailures: boolean; pending?: ReadonlySet<string> },
): Promise<DeviceMembershipPlan> {
  const ordered = orderByGroupReferences(groups);
  const plan: DeviceMembershipPlan = {
    device, groups: ordered, desired: new Map(), deferred: [], differing: [], changed: false, evaluatedGroups: 0,
  };
  if (ordered.length === 0) return plan;
  const rows = await db.select({ groupId: deviceGroupMemberships.groupId, isPinned: deviceGroupMemberships.isPinned })
    .from(deviceGroupMemberships)
    .where(and(
      eq(deviceGroupMemberships.deviceId, device.id),
      eq(deviceGroupMemberships.orgId, device.orgId),
      inArray(deviceGroupMemberships.groupId, ordered.map((g) => g.id)),
    ));
  const current = new Map(rows.map((row) => [row.groupId, row]));

  const position = new Map(ordered.map((g, i) => [g.id, i]));
  const refs = new Map(ordered.map((g) => [g.id, [...collectGroupRefs(g.filterConditions)].filter((ref) => ref !== g.id)]));
  // Candidates placed before the group: the only candidates one-at-a-time
  // evaluation would have settled when it reached the group.
  const earlierRefs = (g: CandidateGroup) =>
    refs.get(g.id)!.filter((ref) => (position.get(ref) ?? Infinity) < position.get(g.id)!);
  const tier = new Map<string, number>();
  for (const g of ordered) tier.set(g.id, Math.max(0, ...earlierRefs(g).map((ref) => tier.get(ref)! + 1)));
  const tiers = Math.max(...tier.values()) + 1;

  const desired = new Map<string, DesiredMembership>();
  const deferred = new Set<string>();
  /** Candidates whose membership is not settled: they differ from their row, or are deferred. */
  const unsettled = new Set<string>();
  const failures = new Map<string, unknown>();
  const settle = (g: CandidateGroup, state: DesiredMembership) => {
    desired.set(g.id, state);
    if (differsFromRow(state, current.get(g.id))) unsettled.add(g.id);
  };
  for (let t = 0; t < tiers; t++) {
    const evaluate: Array<{ key: string; filter: FilterConditionGroup }> = [];
    for (const g of ordered) {
      if (tier.get(g.id) !== t) continue;
      if (refs.get(g.id)!.some((ref) => opts.pending?.has(ref)) || earlierRefs(g).some((ref) => unsettled.has(ref))) {
        deferred.add(g.id);
        unsettled.add(g.id);
        continue;
      }
      if (!isFilterConditionGroup(g.filterConditions)) continue;
      if (g.siteId !== null && device.siteId !== g.siteId) settle(g, 'outside_site');
      else evaluate.push({ key: g.id, filter: g.filterConditions });
    }
    if (evaluate.length === 0) continue;
    const { matched, failed } = await deviceMatchesFilters(device.id, evaluate, GROUP_FILTER_SCOPE);
    for (const { key } of evaluate) {
      if (failed.has(key)) failures.set(key, failed.get(key));
      else settle(ordered[position.get(key)!]!, matched.has(key) ? 'match' : 'miss');
    }
    // Without collecting, only the first failure in reference order is
    // reported: stop once every group of a later tier is placed after it.
    if (!opts.collectFailures && failures.size > 0) {
      const firstFailure = Math.min(...[...failures.keys()].map((id) => position.get(id)!));
      if (ordered.every((g) => tier.get(g.id)! <= t || position.get(g.id)! > firstFailure)) break;
    }
  }

  const failed = ordered.filter((g) => failures.has(g.id));
  if (failed.length > 0) {
    if (!opts.collectFailures) throw failures.get(failed[0]!.id);
    for (const g of failed) console.error(`Failed to evaluate membership for group ${g.id}:`, failures.get(g.id));
    throw evaluationFailure(failed.map((g) => failures.get(g.id)), ordered.length, device.id);
  }
  for (const g of ordered) {
    if (deferred.has(g.id)) {
      plan.deferred.push(g.id);
      continue;
    }
    const state = desired.get(g.id);
    if (state === undefined) continue;
    plan.desired.set(g.id, state);
    plan.evaluatedGroups++;
    if (differsFromRow(state, current.get(g.id))) {
      plan.differing.push(g.id);
      plan.changed = true;
    }
  }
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

export type PlanCheck =
  | { status: 'current' }
  /** The device is gone, moved organization, or its partner or partner-group eligibility changed. */
  | { status: 'ineligible' }
  /**
   * The device's site or some candidate group changed. `groups` are the fresh
   * rows of the planned set that are still dynamic and still own the device; `changedGroups` is every
   * group when the site changed.
   */
  | { status: 'stale'; device: EvaluationDevice; changedGroups: string[]; groups: CandidateGroup[] };

function sameDefinition(planned: CandidateGroup, current: CandidateGroup | undefined): boolean {
  return current !== undefined && current.orgId === planned.orgId && current.partnerId === planned.partnerId
    && current.type === planned.type && current.siteId === planned.siteId
    && current.filterRevision === planned.filterRevision
    && JSON.stringify(current.filterConditions) === JSON.stringify(planned.filterConditions);
}

/**
 * Under the export lock: has anything the plan was computed from changed?
 * One device read and one read of the planned groups. Never adds a group to
 * the planned set, so no group or advisory lock is needed after the export lock.
 */
export async function checkPlanUnderLock(plan: DeviceMembershipPlan): Promise<PlanCheck> {
  const device = await readEvaluationDevice(plan.device.id);
  if (!device || device.orgId !== plan.device.orgId || device.partnerId !== plan.device.partnerId
    || canJoinPartnerGroups(device) !== canJoinPartnerGroups(plan.device)) {
    return { status: 'ineligible' };
  }
  const rows = plan.groups.length === 0 ? [] : await db.select({
    id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, type: deviceGroups.type,
    siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions, filterRevision: deviceGroups.filterRevision,
  }).from(deviceGroups).where(inArray(deviceGroups.id, plan.groups.map((g) => g.id)));
  const current = new Map(rows.map((row) => [row.id, row]));
  const siteMoved = device.siteId !== plan.device.siteId;
  const changedGroups = plan.groups.filter((g) => siteMoved || !sameDefinition(g, current.get(g.id))).map((g) => g.id);
  if (changedGroups.length === 0) return { status: 'current' };
  const groups = plan.groups.flatMap((g) => {
    const row = current.get(g.id);
    return row && row.type === 'dynamic' && ownsDevice(row, device) ? [row] : [];
  });
  return { status: 'stale', device, changedGroups, groups };
}

/** `ids` plus every planned group whose rule references one of them, transitively. */
function withReferencingGroups(ids: readonly string[], groups: readonly CandidateGroup[]): Set<string> {
  const refs = candidateRefs(groups);
  const closure = new Set(ids);
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, groupRefs] of refs) {
      if (!closure.has(id) && [...groupRefs].some((ref) => closure.has(ref))) {
        closure.add(id);
        grew = true;
      }
    }
  }
  return closure;
}

/**
 * The write phase of a plan whose result differs from the device's rows:
 * 1. this device organization's export lock, before any membership row;
 * 2. the recheck: an ineligible device writes nothing; for a changed site or
 *    group, that group and the planned groups that reference it are evaluated
 *    again here, once, over the planned set only. A deleted or re-owned group
 *    drops out of the set, and no group is added to it;
 * 3. one DELETE and one INSERT for every non-deferred group;
 * 4. each deferred group, in reference order, evaluated and written after the
 *    groups it references;
 * 5. one log insert and one after-commit peripheral request.
 */
export async function applyDeviceMembershipPlan(
  plan: DeviceMembershipPlan,
  opts: { collectFailures: boolean },
): Promise<{ evaluatedGroups: number; added: number; removed: number }> {
  await acquireMembershipExportOrgLock(plan.device.orgId);
  const check = await checkPlanUnderLock(plan);
  if (check.status === 'ineligible') return { evaluatedGroups: plan.evaluatedGroups, added: 0, removed: 0 };

  let device = plan.device;
  let desired = new Map(plan.desired);
  let deferredGroups = plan.groups.filter((g) => plan.deferred.includes(g.id));
  if (check.status === 'stale') {
    device = check.device;
    const fresh = new Map(check.groups.map((g) => [g.id, g]));
    const deferred = new Set(plan.deferred);
    // Groups that reference a changed group follow it. Deferred groups are
    // evaluated after the writes anyway, from their fresh rows.
    const affected = withReferencingGroups(check.changedGroups, plan.groups);
    // Groups outside the re-evaluated set whose rows are still to be written:
    // a group saved meanwhile to reference one of them waits for that write.
    const pending = new Set([...plan.differing, ...plan.deferred].filter((id) => !affected.has(id) || deferred.has(id)));
    let again: DeviceMembershipPlan;
    try {
      again = await planDeviceMembershipChanges(device,
        check.groups.filter((g) => affected.has(g.id) && !deferred.has(g.id)), { ...opts, pending });
    } catch (error) {
      // Report against every planned group, not the re-evaluated subset.
      if (opts.collectFailures && error instanceof AggregateError) throw evaluationFailure(error.errors, plan.groups.length, device.id);
      throw error;
    }
    desired = new Map([...desired].filter(([id]) => fresh.has(id) && !affected.has(id)));
    for (const [id, state] of again.desired) desired.set(id, state);
    deferredGroups = orderByGroupReferences(check.groups.filter((g) => deferred.has(g.id) || again.deferred.includes(g.id)));
  }

  const applied = await applyDesiredMemberships(device, desired);
  let evaluatedGroups = desired.size;
  const failures: unknown[] = [];
  for (const group of deferredGroups) {
    // Only filter errors are collected: each filter query runs in its own
    // savepoint, so the transaction stays usable. A failing read or write is
    // thrown and rolls the job back.
    let single: DeviceMembershipPlan;
    try {
      single = await planDeviceMembershipChanges(device, [group], opts);
    } catch (error) {
      if (!(opts.collectFailures && error instanceof AggregateError)) throw error;
      failures.push(...error.errors);
      continue;
    }
    evaluatedGroups += single.evaluatedGroups;
    if (!single.changed) continue;
    const written = await applyDesiredMemberships(device, single.desired);
    applied.added.push(...written.added);
    applied.removed.push(...written.removed);
  }
  if (failures.length > 0) throw evaluationFailure(failures, plan.groups.length, device.id);
  await logAndScheduleMembershipChanges(device, applied);
  return { evaluatedGroups, added: applied.added.length, removed: applied.removed.length };
}
