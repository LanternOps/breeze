/**
 * Peripheral reconciliation after a config write that changes which devices a
 * Peripheral Control feature link governs (#9619): the link added / re-pointed /
 * removed, the config policy deactivated or deleted, an assignment added or
 * removed.
 *
 * A linked peripheral policy applies to the devices its config policy resolves
 * to; an unlinked one falls back to its own targeting (see
 * PeripheralConfigLinkResolution). Either transition moves devices in or out of
 * the policy, so each affected device is re-reconciled
 * (`schedulePeripheralPolicyDevice`). Affected devices are the union of
 *   - the devices the config policy (and children inheriting its link) is
 *     assigned to, expanded per assignment level (partner-wide assignments fan
 *     out through the device org's partner), and
 *   - when `standalone` is set, the devices the peripheral policy's own
 *     targeting covers (they enter or leave link governance with the write).
 * Over-approximating is harmless: reconcile is idempotent and digest-gated.
 *
 * Kept apart from configurationPolicy.ts so that module imports nothing but the
 * DB helper; the queue and resolver modules load only after the request's
 * transaction has committed.
 */
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  peripheralPolicies,
} from '../db/schema';

export type PeripheralLinkAssignment = { level: string; targetId: string };

export type PeripheralLinkReconcileScope = {
  /** Config policy whose assignments (and its children's) define the devices. */
  configPolicyId?: string;
  /** Explicit assignments; overrides the lookup from `configPolicyId`. */
  assignments?: PeripheralLinkAssignment[];
  /** Peripheral policies in play beyond the config policy's current links. */
  peripheralPolicyIds?: string[];
  /** Also reconcile the peripheral policies' own standalone target devices. */
  standalone?: boolean;
};

/** Config-policy ids that share `configPolicyId`'s links: itself plus children. */
async function holderPolicyIds(configPolicyId: string): Promise<string[]> {
  const children = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.parentPolicyId, configPolicyId));
  return [configPolicyId, ...children.map((c) => c.id)];
}

async function linkedPeripheralPolicyIds(configPolicyId: string): Promise<string[]> {
  const rows = await db
    .select({ featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.featureType, 'peripheral_control'),
      isNotNull(configPolicyEffectiveFeatureLinks.featurePolicyId),
      or(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
        eq(configPolicyEffectiveFeatureLinks.sourcePolicyId, configPolicyId),
      ),
    ));
  return rows.flatMap((r) => (r.featurePolicyId ? [r.featurePolicyId] : []));
}

/**
 * Snapshot taken BEFORE a config policy is deleted: the cascade removes its
 * links and assignments, after which the affected devices can no longer be
 * derived. Null when the policy carries no peripheral link.
 */
export async function capturePeripheralLinkDeleteScope(
  configPolicyId: string,
): Promise<{ assignments: PeripheralLinkAssignment[]; peripheralPolicyIds: string[] } | null> {
  const peripheralPolicyIds = await linkedPeripheralPolicyIds(configPolicyId);
  if (peripheralPolicyIds.length === 0) return null;
  return { assignments: await assignmentsOfHolders(configPolicyId), peripheralPolicyIds };
}

async function assignmentsOfHolders(configPolicyId: string): Promise<PeripheralLinkAssignment[]> {
  const holders = await holderPolicyIds(configPolicyId);
  return db
    .select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, holders));
}

/**
 * Devices a linked peripheral policy is governed onto: the assignments of every
 * ACTIVE config policy that links it (inherited links included). A superset of
 * the devices it actually wins on; reconcile is idempotent.
 */
export async function resolveLinkGovernedDeviceIds(peripheralPolicyId: string): Promise<string[]> {
  const rows = await db
    .select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configurationPolicies,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configurationPolicies.status, 'active'),
      ),
    )
    .innerJoin(configPolicyAssignments, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.featureType, 'peripheral_control'),
      eq(configPolicyEffectiveFeatureLinks.featurePolicyId, peripheralPolicyId),
    ));
  if (rows.length === 0) return [];
  const { resolveAssignmentDeviceIdsForProtection } = await import('./featureConfigResolver');
  const deviceIds = new Set<string>();
  for (const row of rows) {
    for (const id of await resolveAssignmentDeviceIdsForProtection(row.level, row.targetId)) deviceIds.add(id);
  }
  return [...deviceIds].sort();
}

export async function resolvePeripheralLinkAffectedDeviceIds(
  scope: PeripheralLinkReconcileScope,
): Promise<string[]> {
  const policyIds = new Set(scope.peripheralPolicyIds ?? []);
  if (scope.configPolicyId) {
    for (const id of await linkedPeripheralPolicyIds(scope.configPolicyId)) policyIds.add(id);
  }
  // Nothing peripheral is linked or was just unlinked: this write is irrelevant.
  if (policyIds.size === 0) return [];

  const assignments = scope.assignments
    ?? (scope.configPolicyId ? await assignmentsOfHolders(scope.configPolicyId) : []);

  const { resolveAssignmentDeviceIdsForProtection } = await import('./featureConfigResolver');
  const deviceIds = new Set<string>();
  for (const assignment of assignments) {
    for (const id of await resolveAssignmentDeviceIdsForProtection(assignment.level, assignment.targetId)) deviceIds.add(id);
  }

  if (scope.standalone) {
    const { resolvePeripheralPolicyStandaloneDeviceIds } = await import('../jobs/peripheralJobs');
    const policies = await db
      .select({
        orgId: peripheralPolicies.orgId,
        partnerId: peripheralPolicies.partnerId,
        targetType: peripheralPolicies.targetType,
        targetIds: peripheralPolicies.targetIds,
        isActive: peripheralPolicies.isActive,
      })
      .from(peripheralPolicies)
      .where(inArray(peripheralPolicies.id, [...policyIds]));
    for (const policy of policies) {
      for (const id of await resolvePeripheralPolicyStandaloneDeviceIds(policy)) deviceIds.add(id);
    }
  }
  return [...deviceIds].sort();
}

/**
 * Enqueues per-device peripheral reconciliation once the caller's transaction
 * has COMMITTED (a rolled-back link write changes nothing to reconcile). Never
 * throws: the config write must not fail over this; the periodic peripheral
 * reconciliation sweep converges the same devices.
 */
export function schedulePeripheralLinkReconcile(scope: PeripheralLinkReconcileScope, trigger: string): void {
  try {
    runAfterDbContextCommit(`peripheralLinkReconcile.${trigger}`, async () => {
      try {
        const { schedulePeripheralPolicyDevice } = await import('../jobs/peripheralJobs');
        const deviceIds = await runOutsideDbContext(() =>
          withSystemDbAccessContext(() => resolvePeripheralLinkAffectedDeviceIds(scope)));
        if (deviceIds.length === 0) return;
        const reason = `config_policy_${trigger.replace(/-/g, '_')}`;
        const results = await Promise.allSettled(
          deviceIds.map((deviceId) => schedulePeripheralPolicyDevice(deviceId, reason)),
        );
        const failed = results.filter((r) => r.status === 'rejected');
        if (failed.length > 0) {
          console.error(
            `[peripheralLinkReconcile] ${failed.length}/${deviceIds.length} device enqueue(s) failed after ${trigger} `
              + `(configPolicy=${scope.configPolicyId ?? 'n/a'}); the periodic sweep will converge:`,
            (failed[0] as PromiseRejectedResult).reason,
          );
        }
      } catch (error) {
        console.error(
          `[peripheralLinkReconcile] could not reconcile after ${trigger} `
            + `(configPolicy=${scope.configPolicyId ?? 'n/a'}); the periodic sweep will converge:`,
          error,
        );
      }
    });
  } catch (error) {
    console.error(`[peripheralLinkReconcile] could not schedule after ${trigger}:`, error);
  }
}

/**
 * Whether a peripheral rule reaches devices through `groupId`: an active
 * standalone peripheral policy that targets the group, or a
 * `peripheral_control` link of an active config policy assigned to it.
 */
export async function groupCarriesPeripheralRule(groupId: string): Promise<boolean> {
  const [standalone] = await db
    .select({ id: peripheralPolicies.id })
    .from(peripheralPolicies)
    .where(and(
      eq(peripheralPolicies.isActive, true),
      eq(peripheralPolicies.targetType, 'group'),
      sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${peripheralPolicies.targetIds} -> 'groupIds') = 'array'
               THEN ${peripheralPolicies.targetIds} -> 'groupIds' ELSE '[]'::jsonb END) AS g(id)
               WHERE lower(g.id) = lower(${groupId}))`,
    ))
    .limit(1);
  if (standalone) return true;
  const [linked] = await db
    .select({ id: configPolicyAssignments.id })
    .from(configPolicyAssignments)
    .innerJoin(
      configurationPolicies,
      and(eq(configPolicyAssignments.configPolicyId, configurationPolicies.id), eq(configurationPolicies.status, 'active')),
    )
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'peripheral_control'),
        isNotNull(configPolicyEffectiveFeatureLinks.featurePolicyId),
      ),
    )
    .where(and(eq(configPolicyAssignments.level, 'device_group'), eq(configPolicyAssignments.targetId, groupId)))
    .limit(1);
  return Boolean(linked);
}

/**
 * Enqueues peripheral reconciliation, once the caller's transaction has
 * COMMITTED, for devices whose standing in a group changed without their
 * membership changing: a person admitted, dismissed or removed them, or the
 * group moved into or out of review. A group's peripheral rule applies in
 * full to a device that executes in the group and only where it is stricter
 * otherwise (`peripheralEffectivePolicy.ts`), so such a change can change the
 * device's rule. `deviceIds` omitted: the group's stored members. Only a
 * group that carries a peripheral rule enqueues anything. Never throws; the
 * periodic peripheral reconciliation sweep converges the same devices.
 */
export function schedulePeripheralReconcileForGroupStanding(
  groupId: string,
  trigger: string,
  deviceIds?: readonly string[],
): void {
  try {
    runAfterDbContextCommit(`peripheralGroupStanding.${trigger}`, async () => {
      try {
        const targets = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
          if (!(await groupCarriesPeripheralRule(groupId))) return [];
          if (deviceIds) return [...new Set(deviceIds)].sort();
          const { storedDeviceIdsForGroups } = await import('./executionGroupMembers');
          return [...((await storedDeviceIdsForGroups([groupId])).get(groupId) ?? [])].sort();
        }));
        if (targets.length === 0) return;
        const { schedulePeripheralPolicyDevice } = await import('../jobs/peripheralJobs');
        const results = await Promise.allSettled(targets.map((deviceId) => schedulePeripheralPolicyDevice(deviceId, trigger)));
        const failed = results.filter((r) => r.status === 'rejected');
        if (failed.length > 0) {
          console.error(
            `[peripheralGroupStanding] ${failed.length}/${targets.length} device enqueue(s) failed after ${trigger} `
              + `(group=${groupId}); the periodic sweep will converge:`,
            (failed[0] as PromiseRejectedResult).reason,
          );
        }
      } catch (error) {
        console.error(`[peripheralGroupStanding] could not reconcile after ${trigger} (group=${groupId}); the periodic sweep will converge:`, error);
      }
    });
  } catch (error) {
    console.error(`[peripheralGroupStanding] could not schedule after ${trigger}:`, error);
  }
}
