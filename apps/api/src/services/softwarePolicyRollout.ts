import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devices, elevationRequests, organizations, softwarePolicies } from '../db/schema';
import { withDevicePartnerPolicyVisibility } from './configPolicyOwnership';
import {
  resolveSecurityAgentsLinksForDevices,
  resolveSoftwarePolicyAssignmentsForDevices,
} from './featureConfigResolver';
import type { PamBridgeInput } from './pamBridge';
import { hasPotentialPamOverlap, previewPamVerdicts } from './softwarePolicyRolloutPam';
import {
  collectSoftwarePolicyEvaluationRules,
  evaluateSoftwarePolicyAgainstInventory,
  evaluateSoftwarePolicyArming,
  getSoftwareInventoryByDeviceIds,
  type SoftwareInventoryRow,
} from './softwarePolicyService';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { notHiddenOrgType } from './unassignedPool/visibility';

const DEVICE_BATCH_SIZE = 200;
const SAMPLE_LIMIT = 25;
const DETAIL_LIMIT_PER_DEVICE = 25;
const PAM_HISTORY_LIMIT_PER_DEVICE = 25;

type Policy = Pick<typeof softwarePolicies.$inferSelect,
  'id' | 'name' | 'mode' | 'priority' | 'rules' | 'enforceMode' | 'remediationOptions'>;
type Observation = Omit<PamBridgeInput, 'orgId' | 'deviceId'>;
type Remediation = { name: string; verb: 'install' | 'uninstall' };
type RemediationChange = Remediation & { change: 'added' | 'removed' };
type DeviceImpact = {
  deviceId: string;
  name: string;
  currentPolicyName: string | null;
  additionalPolicyNames: string[];
  pamPotentialOverlap: boolean;
  pamVerdictChanges: ReturnType<typeof previewPamVerdicts>;
  remediationChanges: RemediationChange[];
};

function remediationCandidates(
  policies: Policy[],
  inventory: SoftwareInventoryRow[],
  managedPolicy: Policy | undefined,
  additive: boolean,
): Map<string, Remediation> {
  const candidates = new Map<string, Remediation>();
  const evaluationRules = collectSoftwarePolicyEvaluationRules(policies);
  const evaluatedPolicies = managedPolicy ? [...policies, managedPolicy] : policies;
  for (const policy of evaluatedPolicies) {
    const installArmed = evaluateSoftwarePolicyArming(policy, 'install').armed;
    const uninstallArmed = evaluateSoftwarePolicyArming(policy, 'uninstall').armed;
    if (!installArmed && !uninstallArmed) continue;

    // Generated security-agent policies still evaluate their own allow rules.
    // Once enabled, a matching explicit block can also veto their installs.
    const options = policy === managedPolicy
      ? { blockedRules: additive ? evaluationRules.blockedRules : undefined }
      : evaluationRules;
    const { violations } = evaluateSoftwarePolicyAgainstInventory(policy, inventory, options);
    for (const violation of violations) {
      if (installArmed && violation.type === 'missing' && violation.rule?.catalogId) {
        const { name, catalogId, minVersion, maxVersion } = violation.rule;
        candidates.set(JSON.stringify(['install', catalogId, minVersion, maxVersion]), { name, verb: 'install' });
      }
      if (uninstallArmed && violation.type === 'unauthorized' && violation.software) {
        const { name, version, vendor } = violation.software;
        candidates.set(JSON.stringify(['uninstall', name, version, vendor]), { name, verb: 'uninstall' });
      }
    }
  }
  return candidates;
}

export function previewRemediation(
  legacy: Policy[],
  additive: Policy[],
  inventory: SoftwareInventoryRow[],
  managedPolicy?: Policy,
): RemediationChange[] {
  const before = remediationCandidates(legacy, inventory, managedPolicy, false);
  const after = remediationCandidates(additive, inventory, managedPolicy, true);
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  return keys.flatMap<RemediationChange>((key) => {
    const previous = before.get(key);
    const proposed = after.get(key);
    if (previous && !proposed) return [{ ...previous, change: 'removed' }];
    if (proposed && !previous) return [{ ...proposed, change: 'added' }];
    return [];
  });
}

async function loadExecutableObservations(orgId: string, deviceIds: string[]) {
  const byDeviceId = new Map<string, Observation[]>();
  if (deviceIds.length === 0) return byDeviceId;

  const recent = db.select({
    path: elevationRequests.targetExecutablePath,
    hash: elevationRequests.targetExecutableHash,
    signer: elevationRequests.targetExecutableSigner,
    publisher: elevationRequests.targetPublisher,
  }).from(elevationRequests)
    .where(and(
      eq(elevationRequests.deviceId, devices.id),
      eq(elevationRequests.orgId, orgId),
      eq(elevationRequests.deviceEpoch, devices.ownershipEpoch),
      eq(elevationRequests.flowType, 'uac_intercept'),
      isNotNull(elevationRequests.targetExecutablePath),
    ))
    .orderBy(desc(elevationRequests.requestedAt), desc(elevationRequests.id))
    .limit(PAM_HISTORY_LIMIT_PER_DEVICE)
    .as('recent_executables');

  const rows = await db.select({
    deviceId: devices.id,
    path: recent.path,
    hash: recent.hash,
    signer: recent.signer,
    publisher: recent.publisher,
  }).from(devices)
    .innerJoinLateral(recent, sql`true`)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, deviceIds)));
  for (const row of rows) {
    if (!row.path) continue;
    const observations = byDeviceId.get(row.deviceId) ?? [];
    observations.push({
      targetExecutablePath: row.path,
      targetExecutableHash: row.hash ?? undefined,
      targetExecutableSigner: row.signer ?? undefined,
      targetPublisher: row.publisher ?? undefined,
    });
    byDeviceId.set(row.deviceId, observations);
  }
  return byDeviceId;
}

async function listPolicies(orgId: string, partnerId: string, match: SQL) {
  return withDevicePartnerPolicyVisibility(db, partnerId, (executor) => executor.select({
    id: softwarePolicies.id,
    name: softwarePolicies.name,
    mode: softwarePolicies.mode,
    priority: softwarePolicies.priority,
    rules: softwarePolicies.rules,
    enforceMode: softwarePolicies.enforceMode,
    remediationOptions: softwarePolicies.remediationOptions,
    managedByLinkId: softwarePolicies.managedByLinkId,
  }).from(softwarePolicies).where(and(
    match,
    eq(softwarePolicies.isActive, true),
    sql`(${softwarePolicies.orgId} = ${orgId} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${partnerId}))`,
  )));
}

async function loadManagedPoliciesByDevice(orgId: string, partnerId: string, deviceIds: string[]) {
  const byDeviceId = new Map<string, Policy>();
  if (deviceIds.length === 0) return byDeviceId;
  const links = await withDevicePartnerPolicyVisibility(db, partnerId, () =>
    resolveSecurityAgentsLinksForDevices(deviceIds),
  );
  const linkIds = [...new Set([...links.values()].filter((id): id is string => id !== null))];
  if (!linkIds.length) return byDeviceId;

  const policies = await listPolicies(orgId, partnerId, inArray(softwarePolicies.managedByLinkId, linkIds));
  const byLinkId = new Map(policies.map((row) => [row.managedByLinkId, row]));
  for (const [deviceId, linkId] of links) {
    const policy = byLinkId.get(linkId);
    if (policy) byDeviceId.set(deviceId, policy);
  }
  return byDeviceId;
}

export function eligibleSoftwarePolicyRolloutOrg(orgId: string) {
  return and(
    eq(organizations.id, orgId),
    isNull(organizations.deletedAt),
    isNull(organizations.offboardingStartedAt),
    inArray(organizations.status, ['active', 'trial']),
    notHiddenOrgType(),
  );
}

export async function previewAdditiveSoftwarePolicies(orgId: string, offset = 0) {
  const [organization] = await db.select({
    partnerId: organizations.partnerId,
    enabled: organizations.additiveSoftwarePoliciesEnabled,
  }).from(organizations).where(eligibleSoftwarePolicyRolloutOrg(orgId)).limit(1);
  if (!organization) return null;

  const summary = {
    devicesEvaluated: 0,
    devicesAffected: 0,
    devicesWithNewPolicies: 0,
    devicesWithPotentialPamOverlap: 0,
    devicesWithPamVerdictChanges: 0,
    devicesWithRemediationChanges: 0,
  };
  const affectedDevices: DeviceImpact[] = [];
  const fingerprint = createHash('sha256');
  const overlapByPolicySet = new Map<string, boolean>();
  let cursor: string | undefined;
  while (!organization.enabled) {
    const page: { id: string; name: string }[] = await db.select({
      id: devices.id,
      name: sql<string>`coalesce(${devices.displayName}, ${devices.hostname})`,
    }).from(devices).where(and(
      eq(devices.orgId, orgId),
      eq(devices.isEphemeral, false),
      notParkedDeviceCondition(),
      cursor ? gt(devices.id, cursor) : undefined,
    )).orderBy(asc(devices.id)).limit(DEVICE_BATCH_SIZE);
    if (!page.length) break;

    summary.devicesEvaluated += page.length;
    const assignments = await withDevicePartnerPolicyVisibility(db, organization.partnerId, () =>
      resolveSoftwarePolicyAssignmentsForDevices(page.map(({ id }) => id)),
    );
    const assigned = page.flatMap((device) => {
      const assignment = assignments.get(device.id);
      if (!assignment) return [];
      const legacyId = assignment.legacy?.featurePolicyId ?? null;
      const additiveIds = assignment.additive;
      if (additiveIds.length === 0) return [];
      return [{ ...device, legacyId, additiveIds }];
    });
    const policyIds = [...new Set(assigned.flatMap(({ additiveIds, legacyId }) =>
      legacyId ? [...additiveIds, legacyId] : additiveIds,
    ))];
    const policies = policyIds.length
      ? await listPolicies(orgId, organization.partnerId, inArray(softwarePolicies.id, policyIds))
      : [];
    const byId = new Map(policies.map((policy) => [policy.id, policy]));
    const managedPoliciesByDevice = await loadManagedPoliciesByDevice(orgId, organization.partnerId, assigned
      .filter(({ additiveIds }) => additiveIds.some((id) => byId.get(id)?.mode === 'blocklist'))
      .map(({ id }) => id));
    const affected = assigned.filter(({ id, additiveIds, legacyId }) =>
      managedPoliciesByDevice.has(id) || additiveIds.some((policyId) => policyId !== legacyId),
    );
    const inventory = await getSoftwareInventoryByDeviceIds(affected.map(({ id }) => id));
    const pamDeviceIds = affected.filter(({ legacyId, additiveIds }) =>
      additiveIds.some((id) => id !== legacyId && (byId.get(id)?.rules.executable?.length ?? 0) > 0),
    ).map(({ id }) => id);
    const observations = await loadExecutableObservations(orgId, pamDeviceIds);

    for (const row of affected) {
      const winner = row.legacyId ? byId.get(row.legacyId) : undefined;
      const legacy = winner ? [winner] : [];
      const additive = row.additiveIds.flatMap((id) => {
        const policy = byId.get(id);
        return policy ? [policy] : [];
      });
      const additional = additive.filter(({ id }) => id !== row.legacyId);
      const policySetKey = JSON.stringify(additive.map(({ id, rules }) => [id, rules.executable]));
      let pamPotentialOverlap = overlapByPolicySet.get(policySetKey);
      if (pamPotentialOverlap === undefined) {
        pamPotentialOverlap = hasPotentialPamOverlap(additive);
        overlapByPolicySet.set(policySetKey, pamPotentialOverlap);
      }

      const pamVerdictChanges = previewPamVerdicts(
        orgId, row.id, observations.get(row.id) ?? [], legacy, additive,
      ).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const managed = managedPoliciesByDevice.get(row.id);
      const remediationChanges = previewRemediation(legacy, additive, inventory.get(row.id) ?? [], managed);

      if (additional.length === 0 && remediationChanges.length === 0) continue;

      summary.devicesAffected++;
      summary.devicesWithNewPolicies += Number(additional.length > 0);
      summary.devicesWithPotentialPamOverlap += Number(pamPotentialOverlap);
      summary.devicesWithPamVerdictChanges += Number(pamVerdictChanges.length > 0);
      summary.devicesWithRemediationChanges += Number(remediationChanges.length > 0);
      fingerprint.update(JSON.stringify([row.id, legacy, additive, managed, pamVerdictChanges, remediationChanges]));

      if (summary.devicesAffected > offset && affectedDevices.length < SAMPLE_LIMIT) {
        affectedDevices.push({
          deviceId: row.id,
          name: row.name,
          currentPolicyName: winner?.name ?? null,
          additionalPolicyNames: additional.map(({ name }) => name).slice(0, DETAIL_LIMIT_PER_DEVICE),
          pamPotentialOverlap,
          pamVerdictChanges: pamVerdictChanges.slice(0, DETAIL_LIMIT_PER_DEVICE),
          remediationChanges: remediationChanges.slice(0, DETAIL_LIMIT_PER_DEVICE),
        });
      }
    }

    if (page.length < DEVICE_BATCH_SIZE) break;
    cursor = page.at(-1)?.id;
  }

  return {
    enabled: organization.enabled,
    summary,
    devices: affectedDevices,
    sampleLimit: SAMPLE_LIMIT,
    detailLimitPerDevice: DETAIL_LIMIT_PER_DEVICE,
    nextOffset: offset + SAMPLE_LIMIT < summary.devicesAffected ? offset + SAMPLE_LIMIT : null,
    pamHistoryLimitPerDevice: PAM_HISTORY_LIMIT_PER_DEVICE,
    fingerprint: fingerprint.update(JSON.stringify(summary)).digest('hex'),
  };
}
