/**
 * The gates an assignment write runs (#12466, plan W02b G1, decision D12).
 *
 * One module, used by the single `POST /:id/assignments`, `DELETE
 * /:id/assignments/:aid` and the staged `POST /:id/assignments/apply`, so the
 * two doors that add or remove an assignment cannot drift apart. The bodies
 * moved here unchanged from the single POST.
 *
 * Not here: target derivation, `validateAssignmentTarget` and the site/device
 * ceiling (`authorizeAssignmentTarget`). Those take a target and read the DB;
 * these three are pure checks over the loaded policy and the caller.
 *
 * The AI tool `apply_configuration_policy` keeps its own refusal semantics.
 */
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import { assignmentWriteAllowed, hasHelperBranding, HELPER_BRANDING_ASSIGNMENT_REFUSAL } from '../../services/helperBranding';
// Imported from configurationPolicy (its re-export), not partnerWideAccess: the
// assignment route tests mock the capability on this module.
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  type getConfigPolicy,
  type ConfigAssignmentLevel,
} from '../../services/configurationPolicy';
import { checkHpCmslWriteAllowed, policyStartsHpCmslCollection } from './hpCmslGate';
import { checkExecutableRulesArmAllowed, policyBringsExecutableRules } from './executableRulesGate';
import { checkAutomaticSoftwareChangeAllowed, policySoftwareChange } from './automaticSoftwareChangeGate';
import { checkOemUpdatesArmAllowed, policyArmsOemUpdates } from './oemUpdatesGate';
import { checkPatchBitLockerArmAllowed, policyArmsPatchBitLocker } from './patchBitLockerGate';
import { checkSecurityAgentsArmAllowed, policyArmsSecurityAgents } from './securityAgentsGate';
import { checkPamLinkWriteAllowed, policyCarriesPamLink } from './pamLinkGate';
import { checkAutomationReachAllowed, policyRunsDeviceActingAutomation } from './automationExecuteGate';

export type LoadedPolicy = NonNullable<Awaited<ReturnType<typeof getConfigPolicy>>>;

export type AssignmentGateResult =
  | { ok: true }
  | { ok: false; status: 403 | 409; body: Record<string, unknown> };

const OK: AssignmentGateResult = { ok: true };

/**
 * Partner-owned policies (org_id NULL) are the partner library (#2280). ANY
 * assignment on one, at any level, added or removed, pushes config into (or
 * strips it from) orgs the caller may not fully control, so every assignment
 * write requires full partner org access: the same capability that gates
 * partner-wide create/update/delete.
 */
export function checkPolicyAssignableBy(auth: AuthContext, policy: LoadedPolicy): AssignmentGateResult {
  if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
    return { ok: false, status: 403, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } };
  }
  return OK;
}

/**
 * Helper branding is partner/organization-only: a site, device-group or device
 * assignment cannot be added to a policy that already carries branding.
 */
export function checkAddLevel(policy: LoadedPolicy, level: ConfigAssignmentLevel): AssignmentGateResult {
  const policyHasBranding = !!policy.featureLinks?.some(
    (l: { featureType: string; inlineSettings?: unknown }) => l.featureType === 'helper' && hasHelperBranding(l.inlineSettings),
  );
  if (!assignmentWriteAllowed(level, policyHasBranding)) {
    return {
      ok: false,
      status: 409,
      body: { error: HELPER_BRANDING_ASSIGNMENT_REFUSAL },
    };
  }
  return OK;
}

/**
 * An added assignment is how an armed policy REACHES devices, so adding one is
 * the same capability as arming it, reached through a second door. Run once per
 * request that adds a row or edits a row's priority or filters (the staged
 * Apply's update); removes do not run it.
 *
 * - #5511 W02 (contract D4), HP CMSL: the effective warranty link is the
 *   policy's own, else the one it inherits (whole link, no merge, D5). An
 *   unresolvable parent fails CLOSED: "can't tell" must not read as "no parent".
 * - #11070, vendor updates: an armed oem_updates link (own, else inherited
 *   whole) needs devices.execute + MFA. Unresolvable parent fails closed.
 * - #13202, BitLocker suspension before restarts: a patch link (own, else
 *   inherited whole) with rebootSuspendBitLocker on needs devices.execute +
 *   MFA, the same as vendor updates. Unresolvable parent fails closed.
 * - #13622 (Strix, round 2), automations: an enabled automation that runs a
 *   script or command or deploys software (own link, else inherited whole)
 *   needs devices:execute + MFA. Unresolvable parent fails closed.
 * - Security agents: a security_agents link (own, else inherited whole) that
 *   enables a vendor needs devices.execute + MFA, the same as writing the link.
 *   Unresolvable parent fails closed.
 * - Executable rules: a software_policy link (own, else inherited whole) to a
 *   software policy whose executable allow/deny rules are in force needs
 *   pam.manage_policy + MFA (`executableRulesGate.ts`). Unresolvable parent
 *   fails closed.
 * - Automatic software change: a software_policy link (own, else inherited
 *   whole) to a software policy that uninstalls or installs software by itself
 *   needs devices.execute + MFA, the same as arming it
 *   (`automaticSoftwareChangeGate.ts`). Unresolvable parent fails closed.
 * - PAM: a `pam` link (own, else inherited whole), whichever way it is set,
 *   decides elevation capture on every device reached, so it needs
 *   pam.manage_policy + MFA (`pamLinkGate.ts`). Unresolvable parent fails
 *   closed.
 *
 * Setting a policy's status to active brings every one of its assignments into
 * force at once, so the activation doors (route and AI tool) run this same
 * check over the policy as it would stand after the write.
 */
type GatedLinkLike = { featureType: string; inlineSettings?: unknown; featurePolicyId?: string | null };
export type GatedFeaturePolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<GatedLinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<GatedLinkLike> | null } | null;
};

/**
 * True when assigning this policy would put any feature `checkAddArming` gates
 * into force: the same eight readings, with no caller to judge. For doors with
 * no person behind them (setup flows), which then do not assign the policy.
 * Keep the two lists the same.
 */
export async function policyArmsGatedFeature(policy: GatedFeaturePolicyLike): Promise<boolean> {
  return policyArmsPersonOnlyFeature(policy)
    || (await policyBringsExecutableRules(policy))
    || (await policySoftwareChange(policy)) !== null
    || policyCarriesPamLink(policy)
    || policyRunsDeviceActingAutomation(policy);
}

/**
 * The gated features the assistant never puts into effect, whatever the user
 * behind it holds: it refuses to assign a policy that arms one of these.
 */
export function policyArmsPersonOnlyFeature(policy: GatedFeaturePolicyLike): boolean {
  return policyStartsHpCmslCollection(policy)
    || policyArmsOemUpdates(policy)
    || policyArmsPatchBitLocker(policy)
    || policyArmsSecurityAgents(policy);
}

export async function checkAddArming(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  policy: GatedFeaturePolicyLike,
): Promise<AssignmentGateResult> {
  if (policyStartsHpCmslCollection(policy)) {
    const gate = checkHpCmslWriteAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (policyArmsOemUpdates(policy)) {
    const gate = checkOemUpdatesArmAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (policyArmsPatchBitLocker(policy)) {
    const gate = checkPatchBitLockerArmAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (policyArmsSecurityAgents(policy)) {
    const gate = checkSecurityAgentsArmAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (await policyBringsExecutableRules(policy)) {
    const gate = checkExecutableRulesArmAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  const softwareChange = await policySoftwareChange(policy);
  if (softwareChange) {
    const gate = checkAutomaticSoftwareChangeAllowed(auth, permissions, softwareChange);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (policyCarriesPamLink(policy)) {
    const gate = checkPamLinkWriteAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }

  if (policyRunsDeviceActingAutomation(policy)) {
    const gate = checkAutomationReachAllowed(auth, permissions);
    if (!gate.allowed) return { ok: false, status: 403, body: gate.body };
  }
  return OK;
}
