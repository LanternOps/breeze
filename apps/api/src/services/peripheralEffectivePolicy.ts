import { createHash } from 'node:crypto';
import { and, eq, inArray, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  devices,
  organizations,
  peripheralPolicies,
  type PeripheralDeviceClass,
  type PeripheralExceptionRule,
  type PeripheralPolicyAction,
  type PeripheralPolicyTargetIds,
  type PeripheralPolicyTargetType,
} from '../db/schema';
import { executionGroupsForDevice, storedGroupIdsForDevice } from './executionGroupMembers';
import {
  loadLinkedPeripheralPolicyIds,
  loadPeripheralControlLinkCandidates,
  peripheralControlLinkWinner,
  type PeripheralControlLinkCandidate,
} from './featureConfigResolver';
import { restrictOnlyPeripheralWinners } from './peripheralStrictness';

export type PeripheralPolicyClass = 'storage' | 'all_usb' | 'bluetooth' | 'thunderbolt';

export type PeripheralPolicyV2 = {
  policyId: string;
  source: 'organization' | 'partner';
  effectiveClass: PeripheralPolicyClass;
  configuredClass: PeripheralPolicyClass;
  action: PeripheralPolicyAction;
  priority: number;
  exceptions: PeripheralExceptionRule[];
};

export type PeripheralPolicyEnvelopeV2 = {
  schemaVersion: 2;
  phase: 'clear_legacy' | 'enforce';
  identity: {
    deviceId: string;
    orgId: string;
    siteId: string;
    groupIds: string[];
  };
  revision: number;
  digest: string;
  generatedAt: string;
  reason: string;
  effectivePolicies: PeripheralPolicyV2[];
};

export interface PeripheralDeviceIdentity {
  deviceId: string;
  orgId: string;
  partnerId: string;
  siteId: string;
  groupIds: string[];
}

export interface PeripheralPolicyCandidate {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  deviceClass: PeripheralDeviceClass;
  action: PeripheralPolicyAction;
  targetType: PeripheralPolicyTargetType;
  priority: number;
  targetIds: PeripheralPolicyTargetIds | null;
  exceptions: PeripheralExceptionRule[] | null;
  isActive: boolean;
}

const targetRank: Record<PeripheralPolicyTargetType, number> = {
  device: 0,
  group: 1,
  site: 2,
  organization: 3,
};

const actionRank: Record<PeripheralPolicyAction, number> = {
  block: 0,
  read_only: 1,
  alert: 2,
  allow: 3,
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Config-policy link governance (#9619).
 *
 * Precedence, stated once:
 *  1. A peripheral policy linked from at least one active configuration policy
 *     (a `peripheral_control` feature link) is GOVERNED BY THE LINK: it applies
 *     to a device iff it is that device's winning `peripheral_control` link
 *     under config-policy assignment (closest level wins). Its own
 *     `targetType`/`targetIds` are ignored while it is linked.
 *  2. A peripheral policy with NO such link keeps its standalone behaviour
 *     (own `targetType`/`targetIds`), so existing customers are unaffected.
 *
 * Unlinking ends the link-governed application; the policy then falls back to
 * rule 2.
 */
export interface PeripheralConfigLinkResolution {
  /** Peripheral policy ids linked from any active configuration policy. */
  linkedPolicyIds: ReadonlySet<string>;
  /** The device's winning `peripheral_control` link target, or null. */
  winningPolicyId: string | null;
}

export function policyTargetsDevice(
  policy: PeripheralPolicyCandidate,
  identity: PeripheralDeviceIdentity,
  configLinks?: PeripheralConfigLinkResolution,
): boolean {
  if (!policy.isActive) return false;
  const ownerMatches = policy.orgId !== null
    ? policy.orgId === identity.orgId
    : policy.partnerId !== null && policy.partnerId === identity.partnerId;
  if (!ownerMatches) return false;
  if (configLinks?.linkedPolicyIds.has(policy.id)) {
    return configLinks.winningPolicyId === policy.id;
  }

  const targets = policy.targetIds ?? {};
  switch (policy.targetType) {
    case 'organization':
      return true;
    case 'site':
      return targets.siteIds?.includes(identity.siteId) ?? false;
    case 'group':
      return targets.groupIds?.some((groupId) => identity.groupIds.includes(groupId)) ?? false;
    case 'device':
      return targets.deviceIds?.includes(identity.deviceId) ?? false;
  }
}

export function comparePeripheralCandidates(
  a: PeripheralPolicyCandidate,
  b: PeripheralPolicyCandidate,
): number {
  const target = targetRank[a.targetType] - targetRank[b.targetType];
  if (target !== 0) return target;

  const owner = Number(a.orgId === null) - Number(b.orgId === null);
  if (owner !== 0) return owner;

  // The only cross-class comparison made by the resolver is exact storage
  // versus its all_usb fallback. Other effective classes admit exact matches only.
  const classRankA = a.deviceClass === 'all_usb' ? 1 : 0;
  const classRankB = b.deviceClass === 'all_usb' ? 1 : 0;
  const configuredClass = classRankA - classRankB;
  if (configuredClass !== 0) return configuredClass;

  const priority = a.priority - b.priority;
  if (priority !== 0) return priority;

  const action = actionRank[a.action] - actionRank[b.action];
  if (action !== 0) return action;
  return compareText(a.id, b.id);
}

function candidatesForEffectiveClass(
  policies: readonly PeripheralPolicyCandidate[],
  effectiveClass: PeripheralPolicyClass,
): PeripheralPolicyCandidate[] {
  if (effectiveClass === 'storage') {
    return policies.filter((policy) => policy.deviceClass === 'storage' || policy.deviceClass === 'all_usb');
  }
  return policies.filter((policy) => policy.deviceClass === effectiveClass);
}

export function resolveEffectivePeripheralPolicySet(input: {
  identity: PeripheralDeviceIdentity;
  policies: readonly PeripheralPolicyCandidate[];
  configLinks?: PeripheralConfigLinkResolution;
}): PeripheralPolicyV2[] {
  const applicable = input.policies.filter((policy) =>
    Number.isSafeInteger(policy.priority)
    && policy.priority >= 0
    && policy.priority <= 1000
    && policyTargetsDevice(policy, input.identity, input.configLinks));
  const effectiveClasses: PeripheralPolicyClass[] = ['storage', 'all_usb', 'bluetooth', 'thunderbolt'];
  const winners: PeripheralPolicyV2[] = [];

  for (const effectiveClass of effectiveClasses) {
    const winner = candidatesForEffectiveClass(applicable, effectiveClass)
      .sort(comparePeripheralCandidates)[0];
    if (!winner) continue;
    winners.push({
      policyId: winner.id,
      source: winner.orgId === null ? 'partner' : 'organization',
      effectiveClass,
      configuredClass: winner.deviceClass,
      action: winner.action,
      priority: winner.priority,
      exceptions: winner.exceptions ?? [],
    });
  }

  return winners.sort((a, b) =>
    compareText(a.effectiveClass, b.effectiveClass) || compareText(a.policyId, b.policyId));
}

type CanonicalValue = null | boolean | number | string | CanonicalValue[] | { [key: string]: CanonicalValue };

function recursivelySortKeys(value: unknown): CanonicalValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) return value.map(recursivelySortKeys);
  if (typeof value !== 'object') {
    throw new TypeError(`Unsupported canonical JSON value: ${typeof value}`);
  }

  const result: { [key: string]: CanonicalValue } = {};
  for (const key of Object.keys(value).sort(compareText)) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) result[key] = recursivelySortKeys(child);
  }
  return result;
}

type DigestEnvelope = Omit<PeripheralPolicyEnvelopeV2, 'digest' | 'generatedAt' | 'reason'>;

export function canonicalPeripheralEnvelopeBytes(envelope: DigestEnvelope): Uint8Array {
  const digestFields = {
    schemaVersion: envelope.schemaVersion,
    phase: envelope.phase,
    identity: {
      deviceId: envelope.identity.deviceId,
      orgId: envelope.identity.orgId,
      siteId: envelope.identity.siteId,
      groupIds: [...envelope.identity.groupIds].sort(compareText),
    },
    revision: envelope.revision,
    effectivePolicies: envelope.effectivePolicies,
  };
  return new TextEncoder().encode(JSON.stringify(recursivelySortKeys(digestFields)));
}

export function digestPeripheralEnvelope(envelope: DigestEnvelope): `sha256:${string}` {
  const digest = createHash('sha256').update(canonicalPeripheralEnvelopeBytes(envelope)).digest('hex');
  return `sha256:${digest}`;
}

export async function loadAndResolveEffectivePeripheralPolicySet(
  deviceId: string,
): Promise<{ identity: PeripheralDeviceIdentity; effectivePolicies: PeripheralPolicyV2[] } | null> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() =>
    loadAndResolveEffectivePeripheralPolicySetInCurrentDbContext(deviceId)));
}

/** One device class of a device's peripheral rule, with the policy's name. */
export interface PeripheralClassRule {
  deviceClass: PeripheralPolicyClass;
  policyId: string;
  /** Null when the policy row could not be named. */
  policyName: string | null;
  action: PeripheralPolicyAction;
}

/**
 * The device's peripheral rule per device class, exactly as the push job
 * resolves it ({@link loadAndResolveEffectivePeripheralPolicySet}), with each
 * policy's name: one entry per class that has a rule (a class with none is
 * allowed), in the resolver's order. Null when the device or its organization
 * is gone. Runs in a system context like the device's effective-peripheral
 * endpoint (`routes/peripheralControl.ts`): the caller must have authorised
 * access to the device first, and it names only the policies that apply to it.
 */
export async function loadPeripheralClassRulesForDevice(deviceId: string): Promise<PeripheralClassRule[] | null> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const resolved = await loadAndResolveEffectivePeripheralPolicySetInCurrentDbContext(deviceId);
    if (!resolved) return null;
    const ids = [...new Set(resolved.effectivePolicies.map((policy) => policy.policyId))];
    const rows = ids.length > 0
      ? await db
          .select({ id: peripheralPolicies.id, name: peripheralPolicies.name })
          .from(peripheralPolicies)
          .where(inArray(peripheralPolicies.id, ids))
      : [];
    const names = new Map(rows.map((row) => [row.id, row.name]));
    return resolved.effectivePolicies.map((policy) => ({
      deviceClass: policy.effectiveClass,
      policyId: policy.policyId,
      policyName: names.get(policy.policyId) ?? null,
      action: policy.action,
    }));
  }));
}

export async function loadAndResolveEffectivePeripheralPolicySetInCurrentDbContext(
  deviceId: string,
): Promise<{ identity: PeripheralDeviceIdentity; effectivePolicies: PeripheralPolicyV2[] } | null> {
  const [device] = await db
    .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (!device) return null;

  const [organization] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, device.orgId))
    .limit(1);
  if (!organization) return null;

  // The device's stored groups. A reviewed group the device is not admitted
  // to, or a refused group, may only make its peripheral rule stricter: see
  // restrictOnlyPeripheralGroups below.
  const storedGroupIds = await storedGroupIdsForDevice(device.id);

  const policyRows = await db
    .select()
    .from(peripheralPolicies)
    .where(and(
      eq(peripheralPolicies.isActive, true),
      or(
        eq(peripheralPolicies.orgId, device.orgId),
        eq(peripheralPolicies.partnerId, organization.partnerId),
      ),
    ));

  // Config-policy link governance (#9619): see PeripheralConfigLinkResolution.
  const [linkedPolicyIds, linkCandidates] = await Promise.all([
    loadLinkedPeripheralPolicyIds(device.id, policyRows.map((row) => row.id)),
    loadPeripheralControlLinkCandidates(device.id),
  ]);
  const candidates = linkCandidates ?? [];

  const identity: PeripheralDeviceIdentity = {
    deviceId: device.id,
    orgId: device.orgId,
    partnerId: organization.partnerId,
    siteId: device.siteId,
    groupIds: [...storedGroupIds].sort(compareText),
  };
  const withGroups = resolveEffectivePeripheralPolicySet({
    identity,
    policies: policyRows,
    configLinks: { linkedPolicyIds, winningPolicyId: peripheralControlLinkWinner(candidates) },
  });

  const restrictOnly = await restrictOnlyPeripheralGroups(device.id, identity.groupIds, policyRows, linkedPolicyIds, candidates);
  if (restrictOnly.size === 0) return { identity, effectivePolicies: withGroups };
  // The rules the device has without those groups; per device class, a
  // group's rule applies only where it is at least as strict
  // (peripheralStrictness.ts).
  const withoutGroups = resolveEffectivePeripheralPolicySet({
    identity: { ...identity, groupIds: identity.groupIds.filter((id) => !restrictOnly.has(id.toLowerCase())) },
    policies: policyRows,
    configLinks: { linkedPolicyIds, winningPolicyId: peripheralControlLinkWinner(candidates, restrictOnly) },
  });
  return { identity, effectivePolicies: restrictOnlyPeripheralWinners(withGroups, withoutGroups) };
}

/**
 * The device's stored groups that carry a peripheral rule for it (a
 * standalone policy targeting the group, or a `peripheral_control` link
 * assigned to it) and in which it does not execute: a reviewed group it is not
 * admitted to, or a refused group. Lower-cased. The device's groups are judged
 * only when one of them carries such a rule, so a device with no group rule
 * pays no extra statement. An admitted device and an ordinary group's member
 * execute in the group, so its rule applies as before.
 */
async function restrictOnlyPeripheralGroups(
  deviceId: string,
  storedGroupIds: readonly string[],
  policies: readonly PeripheralPolicyCandidate[],
  linkedPolicyIds: ReadonlySet<string>,
  linkCandidates: readonly PeripheralControlLinkCandidate[],
): Promise<Set<string>> {
  if (storedGroupIds.length === 0) return new Set();
  const stored = new Map(storedGroupIds.map((id) => [id.toLowerCase(), id]));
  const carrying = new Map<string, string>();
  const consider = (groupId: string) => {
    const id = stored.get(groupId.toLowerCase());
    if (id) carrying.set(id.toLowerCase(), id);
  };
  for (const policy of policies) {
    // A linked policy is targeted by its link, never by its own group list.
    if (!policy.isActive || policy.targetType !== 'group' || linkedPolicyIds.has(policy.id)) continue;
    for (const groupId of policy.targetIds?.groupIds ?? []) consider(groupId);
  }
  for (const row of linkCandidates) if (row.assignmentLevel === 'device_group') consider(row.assignmentTargetId);
  if (carrying.size === 0) return new Set();
  const { executionGroupIds } = await executionGroupsForDevice(deviceId, { scope: 'device', candidateGroupIds: [...carrying.values()] });
  const executing = new Set(executionGroupIds.map((id) => id.toLowerCase()));
  return new Set([...carrying.keys()].filter((id) => !executing.has(id)));
}
