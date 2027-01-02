/**
 * Group assignments of the execution-gated features the agent heartbeat
 * delivers (`pam`, `onedrive_helper`, `helper`: CONFIG_POLICY_FEATURE_TRUST_TIER
 * `execution_gated`), and of the monitors that act on the device (#13824 A3c).
 *
 * A `device_group` assignment of such a feature applies to the device only
 * where the device executes in that group: an ordinary group it is a stored
 * member of, a reviewed group a person admitted it to. A stored member of a
 * reviewed group no person admitted, or of a refused group, falls to the next
 * assignment that applies. Candidate groups are the device's stored groups
 * and the groups it is admitted to (an admitted device the rule no longer
 * matches has no membership row). Only groups that hold a candidate are
 * judged (`executionGroupsForDevice`, the device's own rows), so a device with
 * no such group assignment costs no judgement statement.
 */
import { withDbTransactionIfHeld } from '../db';
import { isExecutionGatedFeatureType, type ConfigFeatureType } from './configFeatureTypes';
import type { DeviceHierarchy } from './deviceHierarchy';
import {
  candidatesWithLink,
  type ApplicabilityRule,
  type DevicePolicySet,
  type PolicyCandidate,
  type PolicySetFeatureType,
  type PolicySetLink,
} from './devicePolicySet';
import { executionGroupsForDevice, executionGroupsForDevices, storedAndAdmittedGroupIdsForDevice } from './executionGroupMembers';
import type { DbExecutor } from './monitors/monitorCompiler';

const key = (id: string) => id.toLowerCase();

/**
 * The device's execution groups among `candidateGroupIds` (lower-case). The
 * judgement runs in its own savepoint when a context is held, so a failed
 * read fails the caller's feature without aborting the request's context.
 */
async function executionGroupKeys(deviceId: string, candidateGroupIds: readonly string[], executor?: DbExecutor): Promise<Set<string>> {
  if (candidateGroupIds.length === 0) return new Set();
  const { executionGroupIds } = await withDbTransactionIfHeld(() => executionGroupsForDevice(deviceId, {
    scope: 'device', candidateGroupIds, ...(executor ? { executor } : {}),
  }));
  return new Set(executionGroupIds.map(key));
}

/**
 * The groups whose assignments are candidates for the device: from the
 * caller's hierarchy (stored and admitted groups) when it has one, else read
 * in one statement.
 */
export async function candidateGroupIdsForDevice(deviceId: string, passed?: DeviceHierarchy, executor?: DbExecutor): Promise<string[]> {
  if (passed) return [...new Set([...passed.groupIds, ...(passed.admittedGroupIds ?? [])])];
  const { stored, admitted } = await storedAndAdmittedGroupIdsForDevice(deviceId, executor);
  return [...new Set([...stored, ...admitted])];
}

/**
 * Keep a `device_group` row only when the device executes in that group;
 * every other level is kept. Judges only the groups the rows name; with the
 * device's `set`, only those the set has not judged yet.
 */
export async function keepExecutionGroupAssignments<T extends { level: string; targetId: string }>(
  deviceId: string,
  rows: readonly T[],
  executor?: DbExecutor,
  set?: DevicePolicySet,
): Promise<T[]> {
  const groupTargets = [...new Set(rows.filter((row) => row.level === 'device_group').map((row) => key(row.targetId)))];
  if (groupTargets.length === 0) return [...rows];
  const runs = set
    ? await executionGroupsOfSet(set, groupTargets, executor)
    : await executionGroupKeys(deviceId, groupTargets, executor);
  return rows.filter((row) => row.level !== 'device_group' || runs.has(key(row.targetId)));
}

/**
 * The set with its hierarchy's group list widened to the stored and the
 * admitted groups, for `applicableCandidates`: every group assignment that may
 * reach the device. Unjudged, so a superset: for a pre-filter, or before
 * {@link executionCandidatesWithLink} keeps the groups the device executes in.
 */
export function withAdmittedGroups(set: DevicePolicySet): DevicePolicySet {
  const admitted = set.hierarchy.admittedGroupIds ?? [];
  if (admitted.length === 0) return set;
  return { ...set, hierarchy: { ...set.hierarchy, groupIds: [...new Set([...set.hierarchy.groupIds, ...admitted])] } };
}

/** Per set, the judgement that decided each group (lower-case id): the execution groups among those judged together. */
const judgedGroupsOfSet = new WeakMap<DevicePolicySet, Map<string, Promise<Set<string>>>>();

/**
 * The device's execution groups among `groupKeys`, each group judged once per
 * set, whichever resolver asks first. A failed judgement is forgotten, so the
 * next resolver given the set judges again.
 */
async function executionGroupsOfSet(set: DevicePolicySet, groupKeys: readonly string[], executor?: DbExecutor): Promise<Set<string>> {
  const judged = judgedGroupsOfSet.get(set) ?? new Map<string, Promise<Set<string>>>();
  judgedGroupsOfSet.set(set, judged);
  const unjudged = groupKeys.filter((group) => !judged.has(group));
  if (unjudged.length > 0) {
    const judgement = executionGroupKeys(set.deviceId, unjudged, executor).catch((err: unknown) => {
      for (const group of unjudged) judged.delete(group);
      throw err;
    });
    for (const group of unjudged) judged.set(group, judgement);
  }
  const judgements = await Promise.all(new Set(groupKeys.map((group) => judged.get(group)!)));
  return new Set(judgements.flatMap((runs) => [...runs]));
}

/**
 * Judge the group candidates of many devices' sets in one read, before a
 * resolver is given each of them: {@link executionCandidatesWithLink} then
 * reads nothing. Each device is judged on its own rows, as for one set.
 */
export async function primeExecutionGroups(sets: readonly DevicePolicySet[]): Promise<void> {
  const targets = sets.map((set) => ({ set, groups: gatedGroupTargets(set) })).filter(({ groups }) => groups.length > 0);
  if (targets.length === 0) return;
  const byDevice = await withDbTransactionIfHeld(() => executionGroupsForDevices(targets.map(({ set }) => set.deviceId), {
    scope: 'device', candidateGroupIds: [...new Set(targets.flatMap(({ groups }) => groups))],
  }));
  for (const { set, groups } of targets) {
    const runs = Promise.resolve(new Set((byDevice.get(set.deviceId)?.executionGroupIds ?? []).map(key)));
    judgedGroupsOfSet.set(set, new Map(groups.map((group) => [group, runs])));
  }
}

/** The set's group candidates that carry a link of an execution-gated feature. */
function gatedGroupTargets(set: DevicePolicySet): string[] {
  const groups = new Set(set.hierarchy.groupIds.map(key));
  for (const id of set.hierarchy.admittedGroupIds ?? []) groups.add(key(id));
  const targets = new Set<string>();
  for (const candidate of set.candidates) {
    if (candidate.level !== 'device_group' || !groups.has(key(candidate.targetId))) continue;
    const gated = Object.keys(candidate.links).some((featureType) => isExecutionGatedFeatureType(featureType as ConfigFeatureType));
    if (gated) targets.add(key(candidate.targetId));
  }
  return [...targets];
}

/**
 * `candidatesWithLink` for an execution-gated feature: group candidates come
 * from the device's stored and admitted groups, and a group's assignment is
 * kept only where the device executes in that group. The set's groups are
 * judged once per set, all that carry an execution-gated link together, and
 * only when a group candidate carries one.
 */
export async function executionCandidatesWithLink(
  set: DevicePolicySet,
  featureType: PolicySetFeatureType,
  rule: ApplicabilityRule,
): Promise<Array<{ candidate: PolicyCandidate; link: PolicySetLink }>> {
  const linked = candidatesWithLink(withAdmittedGroups(set), featureType, rule);
  if (!linked.some(({ candidate }) => candidate.level === 'device_group')) return linked;
  const runs = await executionGroupsOfSet(set, gatedGroupTargets(set));
  return linked.filter(({ candidate }) => candidate.level !== 'device_group' || runs.has(key(candidate.targetId)));
}
