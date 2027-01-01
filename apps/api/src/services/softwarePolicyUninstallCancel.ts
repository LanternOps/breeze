/**
 * Cancels a software policy's automatic uninstalls of some titles that no
 * agent has claimed yet (#8959 W4a). Used when a person ends a decision to
 * remove: Stop removing (the rule's autoRemove flag is cleared), Clear (the
 * rule goes), Approve, and a policy save that disarms titles (#14736).
 * Nothing is reinstalled.
 *
 * Only automatic, policy-sourced commands are cancelled: `source =
 * 'software_policy'` and no requester. A person's removal run, a one-device
 * uninstall and a verified manual remediation each carry their requester and
 * are left alone. The command payload carries no vendor, so every uninstall of
 * the name queued by that policy is cancelled. The cancel propagation settles
 * each command's compliance row, so the next pass may decide again.
 */
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands, devices, organizations, type SoftwarePolicyRuleDefinition } from '../db/schema';
import { cancelDeviceCommands } from './commandCancelPropagation';
import { CommandTypes } from './commandQueue';
import { complianceRowIdsOfCommands, lockComplianceRows } from './softwareComplianceRowLock';
import { matchesSoftwareRule, normalizeSoftwarePolicyRules } from './softwarePolicyService';
import {
  disarmsRemoval, rulesArmedForRemoval, uninstallsUnnamedSoftware, type SoftwarePolicyRemovalState,
} from './softwarePolicyRemovalArming';
import { readRuleList } from './softwarePolicyRuleLists';

/**
 * Where the policy's commands may be: its organization's devices, or for a
 * partner-wide list (#14736) the devices of every organization of its partner.
 */
type UninstallScope = { orgId: string } | { partnerId: string };

/** The policy's automatic uninstalls that no agent has claimed yet, inside the scope. */
function queuedAutomaticUninstalls(policyId: string, scope: UninstallScope): SQL {
  const scopeDevices = 'orgId' in scope
    ? db.select({ id: devices.id }).from(devices).where(eq(devices.orgId, scope.orgId))
    : db.select({ id: devices.id }).from(devices).where(inArray(
      devices.orgId,
      db.select({ id: organizations.id }).from(organizations).where(eq(organizations.partnerId, scope.partnerId)),
    ));
  return and(
    eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
    eq(deviceCommands.status, 'pending'),
    isNull(deviceCommands.createdBy),
    sql`${deviceCommands.payload} ->> 'source' = 'software_policy'`,
    sql`${deviceCommands.payload} ->> 'policyId' = ${policyId}`,
    inArray(deviceCommands.deviceId, scopeDevices),
  )!;
}

/** The titles of one policy whose automatic uninstalls end, and why. */
export interface PolicyUninstallCancel {
  policyId: string;
  names: readonly string[];
  reason: string;
  /** The caller goes on to write every compliance row of the policy, so they are locked here, in the one order. */
  locksPolicyRows?: boolean;
}

export async function cancelAutomaticPolicyUninstalls(params: UninstallScope & PolicyUninstallCancel): Promise<number> {
  return (await cancelAutomaticUninstallsOfPolicies(params, [params]))[0]!;
}

/** {@link cancelAutomaticPolicyUninstalls} for several policies under one round of locks; the count of each, in their order. */
export async function cancelAutomaticUninstallsOfPolicies(
  scope: UninstallScope,
  cancels: readonly PolicyUninstallCancel[],
): Promise<number[]> {
  const wheres = cancels.map((cancel): SQL | null => {
    const names = Array.from(new Set(cancel.names.map((name) => name.trim().toLowerCase()).filter(Boolean)));
    if (names.length === 0) return null;
    return and(
      queuedAutomaticUninstalls(cancel.policyId, scope),
      sql`lower(${deviceCommands.payload} ->> 'name') IN (${sql.join(names.map((name) => sql`${name}`), sql`, `)})`,
    )!;
  });
  const where = or(...wheres.flatMap((one) => one ?? []));
  if (!where) return cancels.map(() => 0);
  // The commands of every policy in id order, then their compliance rows in id
  // order, as a person's removal locks the same rows (`softwareRemoval/run.ts`),
  // so the two wait for each other and never deadlock.
  await db.select({ id: deviceCommands.id }).from(deviceCommands).where(where).orderBy(deviceCommands.id).for('update');
  const wholePolicies = cancels.filter((cancel, index) => cancel.locksPolicyRows && wheres[index]).map((cancel) => cancel.policyId);
  await lockComplianceRows(
    await complianceRowIdsOfCommands(where),
    wholePolicies.length > 0 ? sql`policy_id IN (${sql.join(wholePolicies.map((id) => sql`${id}::uuid`), sql`, `)})` : undefined,
  );
  const counts: number[] = [];
  for (const [index, { reason }] of cancels.entries()) {
    const own = wheres[index];
    counts.push(own ? (await cancelDeviceCommands({ where: own, result: { status: 'cancelled', error: reason } })).length : 0);
  }
  return counts;
}

export const POLICY_SAVE_CANCEL_REASONS = {
  policy_update: 'The software policy was changed and no longer removes this application',
  policy_delete: 'The software policy was deleted',
} as const;
export type PolicySaveCancelReason = keyof typeof POLICY_SAVE_CANCEL_REASONS;

type RuleMatcher = (title: { name: string; version: string | null }) => boolean;

/**
 * Matches a queued command against rules on what its payload carries: the
 * name and the version. The payload has no vendor, so a rule's vendor is not
 * compared (Stop removing cancels by name for the same reason).
 */
function matcher(rules: ReadonlyArray<Record<string, unknown>>): RuleMatcher {
  const usable = rules
    .filter((rule) => typeof rule.name === 'string' && rule.name !== '')
    .map((rule) => ({ ...rule, vendor: undefined }) as unknown as SoftwarePolicyRuleDefinition);
  return (title) => usable.some((rule) => matchesSoftwareRule({ ...title, vendor: null, catalogId: null }, rule));
}

/**
 * The queued names a save stopped removing (#14736): a name some rule armed
 * before the save matched and that the saved state does not remove: no rule
 * armed after it matches, and it is not left unnamed on an allowlist that
 * removes unnamed software and did not become an allowlist with this save. The
 * cancel is by name, so a name still removed for any of its queued versions is
 * kept. A rule's vendor is not compared (matcher), so an allow rule for one
 * vendor also cancels another vendor's title; the next pass decides it again.
 */
export function disarmedUninstallNames(
  stored: SoftwarePolicyRemovalState,
  saved: SoftwarePolicyRemovalState,
  queued: ReadonlyArray<{ name: string; version: string | null }>,
): string[] {
  // An allowlist's rules as the workers read them, without blanks around a name.
  const [before, after] = [stored, saved].map((state) =>
    (stored.mode === 'allowlist' ? { ...state, rules: normalizeSoftwarePolicyRules(state.rules) } : state)) as [
    SoftwarePolicyRemovalState, SoftwarePolicyRemovalState,
  ];
  const armedBefore = matcher(rulesArmedForRemoval(before));
  const armedAfter = matcher(rulesArmedForRemoval(after));
  const allowedAfter = before.mode === 'allowlist' && uninstallsUnnamedSoftware(after)
    ? matcher(readRuleList(after.rules, 'software'))
    : () => true;
  const stillArmed = new Set<string>();
  const disarmed = new Map<string, string>();
  for (const title of queued) {
    const key = title.name.trim().toLowerCase();
    if (armedAfter(title) || !allowedAfter(title)) stillArmed.add(key);
    else if (armedBefore(title) && !disarmed.has(key)) disarmed.set(key, title.name);
  }
  return [...disarmed].filter(([key]) => !stillArmed.has(key)).map(([, name]) => name);
}

/**
 * On a policy save (#14736): cancels the policy's queued automatic uninstalls
 * of the titles the save stopped removing, judged from the stored row the save
 * locked (`before`) and the row it wrote (`after`). Run it inside the save's
 * transaction, after its write: a save that did not land cancels nothing. A
 * save that disarms no rule reads no command; callers that must not load this
 * module for every save check `disarmsRemoval` first.
 */
export async function cancelDisarmedPolicyUninstalls(params: {
  policy: { id: string; orgId: string | null; partnerId: string | null };
  before: SoftwarePolicyRemovalState;
  after: SoftwarePolicyRemovalState;
  reason: PolicySaveCancelReason;
}): Promise<{ names: string[]; cancelled: number }> {
  const none = { names: [], cancelled: 0 };
  if (!disarmsRemoval(params.before, params.after)) return none;

  const scope: UninstallScope | null = params.policy.orgId
    ? { orgId: params.policy.orgId }
    : params.policy.partnerId ? { partnerId: params.policy.partnerId } : null;
  if (!scope) return none;

  const queued = await db
    .selectDistinct({
      name: sql<string | null>`${deviceCommands.payload} ->> 'name'`,
      version: sql<string | null>`${deviceCommands.payload} ->> 'version'`,
    })
    .from(deviceCommands)
    .where(queuedAutomaticUninstalls(params.policy.id, scope));
  const names = disarmedUninstallNames(
    params.before,
    params.after,
    queued.flatMap((row) => (row.name ? [{ name: row.name, version: row.version }] : [])),
  );
  if (names.length === 0) return none;
  const cancelled = await cancelAutomaticPolicyUninstalls({
    ...scope,
    policyId: params.policy.id,
    names,
    reason: POLICY_SAVE_CANCEL_REASONS[params.reason],
    // A policy that goes off is marked out of force on each device next (#15435).
    locksPolicyRows: params.after.isActive === false,
  });
  return { names, cancelled };
}
