import { AutomationTriggerError, automationSettingsTriggerError } from './configPolicyAutomationTriggers';
import { ScheduleTimeZoneError } from './scheduleTimeZone';
import { db } from '../db';
import { securitySettingsAutoQuarantine, withoutFeatureLinkAuthority } from './securityScanQuarantineAuthority';
import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import { POLICY_AUTOMATION_EVENT_TYPES, CONFIG_FEATURE_TYPES, RETIRED_CONFIG_FEATURE_TYPES, isRetiredConfigFeatureType, ORG_SCOPED_ONLY_FEATURE_TYPES, type ConfigFeatureType } from '@breeze/shared/constants';
import { configurationPolicies, configPolicyEffectiveFeatureLinks, configPolicyFeatureLinks, configPolicyAssignments, automationPolicyCompliance } from '../db/schema';
import { eq, and, desc, inArray, notInArray, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { mfaGatedToolError } from './aiToolMfaGate';
import { codeAuthorityForToolCaller, ConfigPolicyCodeAuthoringError } from './configPolicyCodeAuthoring';
import { filterLegibleAssignments } from './configPolicyLegibleAssignments';
import type { AiTool, PreFilingVerdict } from './aiTools';
import {
  backupInlineSettingsSchema,
  backupProfileLinkedInlineSettingsSchema,
  complianceInlineSettingsSchema,
  maintenanceInlineSettingsSchema,
  onedriveHelperInlineSettingsSchema,
  helperInlineSettingsSchema,
  securityAgentsInlineSettingsSchema,
  systemProtectionInlineSettingsSchema,
  containmentInlineSettingsSchema,
  wakeOnLanInlineSettingsSchema,
  oemUpdatesInlineSettingsWriteSchema,
  warrantyInlineSettingsSchema,
} from '@breeze/shared/validators';
import { checkSecurityAgentsLinkWrite, SecurityAgentsLinkWriteError } from './securityAgents/securityAgentsLinkWrite';
import { checkSecurityRuleSetsWrite } from '../routes/configurationPolicies/securityRuleSetGate';
import {
  AUTOMATION_EXECUTE_REQUIRED_CODE,
  AUTOMATION_EXECUTE_REQUIRED_MESSAGE,
  AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE,
  automationOverrideDeleteActsBeyond,
  automationWriteActsOnDevicesBeyond,
  checkAutomationExecuteAllowed,
  policyRunsDeviceActingAutomation,
} from '../routes/configurationPolicies/automationExecuteGate';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { getUserPermissions } from './permissions';
import { checkOemUpdatesLinkWrite, OemUpdatesLinkWriteError } from './oemUpdates/oemUpdatesLinkWrite';
import {
  oemUpdatesPreviousForWrite,
  overrideDeleteArmsOemUpdates,
  policyArmsOemUpdates,
} from '../routes/configurationPolicies/oemUpdatesGate';
import {
  overrideDeleteArmsPatchBitLocker,
  patchBitLockerPreviousForWrite,
  policyArmsPatchBitLocker,
} from '../routes/configurationPolicies/patchBitLockerGate';
import { patchBitLockerTurnsOn, PatchBitLockerLinkWriteError } from './patchBitLockerLinkWrite';
import {
  overrideDeleteArmsSecurityAgents,
  policyArmsSecurityAgents,
} from '../routes/configurationPolicies/securityAgentsGate';
import { overrideDeleteStartsHpCmslCollection, policyStartsHpCmslCollection } from '../routes/configurationPolicies/hpCmslGate';
import {
  EXECUTABLE_RULES_REACH_MESSAGE, inheritedSoftwarePolicyLink, linkBringsExecutableRules, linkChangeBringsExecutableRules, policyBringsExecutableRules,
  softwarePolicyLinkInEffect,
} from '../routes/configurationPolicies/executableRulesGate';
import {
  AUTOMATIC_SOFTWARE_CHANGE_REFUSALS, linkSoftwareChange, newLinkSoftwareChange, policySoftwareChange,
} from '../routes/configurationPolicies/automaticSoftwareChangeGate';
import { policyEffectiveSoftwareChange, type AutomaticSoftwareChange } from './configPolicyAutomaticSoftwareChange';
import { LockedLinkWriteRefusal } from './configPolicySoftwarePolicyLink';
import { aiCallerDevicesExecuteRefusal } from './softwarePolicyAuthorization';
import { policyEffectivelyLinksExecutableRules } from './configPolicyExecutableRules';
import { policyCarriesPamLink } from '../routes/configurationPolicies/pamLinkGate';
import { PAM_LINK_MANAGE_POLICY_MESSAGE, PamLinkWriteError } from './configPolicyPamLink';
import { aiCallerPamManagePolicyRefusal } from './softwarePolicyExecutableRulesAuthorization';
import { AI_AUTO_INSTALL_REFUSAL_MESSAGE } from './aiToolsSoftwarePolicyAudit';
import { sanitizeThrownToolError } from './aiToolErrors';
import { withoutObservedStateValues } from './complianceRuleResults';
import {
  uncollectableComplianceRegistryPaths,
  uncollectableComplianceRegistryPathMessage,
} from '../routes/agents/policyProbeSafety';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { deviceScopeCondition } from './aiToolsSiteScope';
import { describeFirstZodIssue } from '../lib/zodIssues';
import { INLINE_SETTINGS_EXAMPLES } from './aiToolsConfigPolicyExamples';
import { CONFIG_POLICY_ORG_ID_DESCRIPTION, CONFIG_POLICY_OWNER_SCOPE_DESCRIPTION } from './aiToolSchemas';
import { resolveWritableToolOrgId, withOwnerScopeOption } from './aiToolWriteOrg';
import { describeMaintenanceSchedule } from './maintenanceWindowProjection';
import { selfReportedGroupAssignmentWarnings } from './configPolicyGroupGating';
import { assignmentWriteAllowed, brandingWriteError, hasHelperBranding, HELPER_BRANDING_ASSIGNMENT_REFUSAL } from './helperBranding';
import {
  resolveEffectiveConfig,
  previewEffectiveConfig,
  assignPolicy,
  unassignPolicy,
  getConfigPolicy,
  createConfigPolicy,
  updateConfigPolicy,
  deleteConfigPolicy,
  addFeatureLink,
  isBackupProfileReference,
  updateFeatureLink,
  WarrantyConsentError,
  policyEffectivelyEnablesHpCmslCollection,
  policyEffectivelyArmsOemUpdates,
  policyEffectivelyArmsPatchBitLocker,
  assignmentRemovalExposesPatchBitLocker,
  policyWithdrawalExposesPatchBitLocker,
  patchLinkDeleteExposesPatchBitLocker,
  policyEffectivelyArmsSecurityAgents,
  policyEffectivelyCarriesPamLink,
  policyEffectivelyRunsDeviceActingAutomation,
  removeFeatureLink,
  listFeatureLinks,
  listAssignments,
  validateAssignmentTarget,
  authorizeAssignmentTarget,
  canManagePartnerWidePolicies,
  policyAccessCondition,
  policyReadCondition,
  PolicyNotReadableError,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PolicyHasChildrenError,
  type EffectiveConfiguration,
} from './configurationPolicy';
import {
  getConfigPolicyComplianceByPolicy,
  complianceDeviceInOrg,
  complianceSiteCondition,
  currentConfigRuleResult,
} from '../routes/policyManagement/helpers';
import { describeAppliedRestrictions, type AppliedRestrictions } from './effectiveConfigRestrictions';
import { projectEffectiveConfigForAuth, projectFeatureLinksForReader } from './configPolicyLinkProjection';
import { featureLinkUpdateAuditDetails } from './configPolicyLinkAudit';
import { auditToolWrite } from './aiToolsSecurityPolicyShared';

/** What the compliance counts and rows cover; the policy page says the same. */
const COMPLIANCE_COVERAGE_NOTE =
  'Last results of the current rules, inherited ones included. A device that left a policy keeps its last result here. '
  + 'Policies that inherit from one parent share the results of its rules, so do not add policies up.';

// Config-policy mutations reached through AI or MCP match the HTTP
// `requireMfa()` boundary: a human session must carry the live MFA claim before
// it can change what takes effect across a fleet. Which (tool, action) pairs are
// gated, who is exempt (ai_agent principals) and the coded refusal all live in
// services/aiToolMfaGate.ts, which the MCP catalog also reads (#8340) — so the
// handlers below call `mfaGatedToolError` with their own tool name rather than
// deciding locally.

/**
 * Feature types whose inline settings are validated here, in the handler, rather
 * than left to throw out of decomposeInlineSettings.
 *
 * Two reasons, one per flag:
 *
 * - `normalize: true` — addFeatureLink/updateFeatureLink keep the feature link's
 *   inlineSettings JSONB as a compatibility/UI mirror alongside the normalized
 *   settings tables. decomposeInlineSettings runs the raw input back through the
 *   same schema when writing the normalized row, so that row always carries
 *   schema defaults — but the JSONB mirror gets whatever was passed in. Without
 *   pre-normalizing, the AI path leaves the mirror storing un-defaulted raw input
 *   while every other write path gets defaults filled in. (Mirrors
 *   validateRingAutoApprove's shape, aiToolsPolicyPrereqs.ts.)
 * - validating at all — decomposeInlineSettings uses `.parse()`, so a bad payload
 *   throws a ZodError that `safeHandler` hands to `sanitizeThrownToolError`,
 *   which is fail-closed and replaces it with GENERIC_TOOL_ERROR_MESSAGE. The
 *   model then has no idea which input to fix.
 */
export const VALIDATED_INLINE_SETTINGS: Record<string, { schema: { safeParse: (raw: unknown) => any }; normalize: boolean }> = {
  onedrive_helper: { schema: onedriveHelperInlineSettingsSchema, normalize: true },
  // #13240 W02: validates the Assist fields only (older keys pass through), so
  // a bad link or tab is named to the model, as the HTTP route rejects it.
  helper: { schema: helperInlineSettingsSchema, normalize: true },
  // #6312: without this entry a malformed maintenance payload throws out of
  // decomposeInlineSettings and reaches the model as GENERIC_TOOL_ERROR_MESSAGE,
  // so it cannot learn that (say) its recurrence value is not one of the four.
  maintenance: { schema: maintenanceInlineSettingsSchema, normalize: true },
  // #5511 W02: the CLIENT schema, so an assistant that invents an hpCmsl
  // consent object is told which field is wrong. It still cannot ENABLE
  // collection — addFeatureLink refuses without an authenticated actor, and
  // this Tier-2 tool has none.
  warranty: { schema: warrantyInlineSettingsSchema, normalize: false },
  // #6669: validate-only. The reference used to advertise `name` and
  // `config_file_check`, which the evaluator never reads, so assistant-built
  // rules saved and then evaluated as permanent failures. Not normalized: the
  // stored JSONB keeps whatever UI-only keys (description, remediation) the
  // caller sent, exactly as the HTTP route stores it.
  compliance: { schema: complianceInlineSettingsSchema, normalize: false },
  // #4754: strict schema, so an AI-guessed key (e.g. onFailure) is named in the
  // error instead of surfacing as the generic tool error. Normalized so the
  // JSONB stores the default-filled object, matching the HTTP route.
  system_protection: { schema: systemProtectionInlineSettingsSchema, normalize: true },
  containment: { schema: containmentInlineSettingsSchema, normalize: true },
  // #6960: strict, so a guessed key (or a pasted secret) is named in the error.
  // Arming (enabled:true) and featurePolicyId are refused earlier, by
  // securityAgentsToolRefusal.
  security_agents: { schema: securityAgentsInlineSettingsSchema, normalize: true },
  // #11070: strict. Arming, featurePolicyId and closed gates are refused
  // earlier, by oemUpdatesToolRefusal.
  oem_updates: { schema: oemUpdatesInlineSettingsWriteSchema, normalize: true },
  // #10838: strict; configureSettings must be false until writes ship.
  wake_on_lan: { schema: wakeOnLanInlineSettingsSchema, normalize: true },
};

/**
 * #6960: an assistant never arms installs. Runs the shared security_agents
 * link-write check with arming NOT authorized, ahead of schema validation, and
 * maps the arming refusal to the same message every other AI install path uses.
 * Returns a tool result string, or null when the write may proceed.
 */
function securityAgentsToolRefusal(featurePolicyId: unknown, inlineSettings: unknown): string | null {
  const check = checkSecurityAgentsLinkWrite({
    featurePolicyId: featurePolicyId === undefined ? undefined : (featurePolicyId as string | null),
    inlineSettings,
    armAuthorized: false,
  });
  if (check.ok) return null;
  if (check.refusal.body.code === 'security_agents_execute_required') {
    return JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE });
  }
  return JSON.stringify({ error: check.refusal.body.error, code: check.refusal.body.code });
}

/**
 * #11070: an assistant never arms vendor updates. Turning them on, adding a
 * category, switching overnight reboot on or unblocking an update installs
 * vendor drivers, firmware or a BIOS and may reboot devices, which needs a
 * person with devices.execute + MFA. Narrowing (switching off, removing a
 * category, blocking an update) is allowed.
 */
export const OEM_UPDATES_AI_REFUSAL_MESSAGE =
  'The assistant cannot turn on vendor updates. Turning them on, adding an update category, switching on overnight '
  + 'reboot, unblocking an update, assigning or activating a policy that has them on all install vendor drivers, '
  + 'firmware or BIOS updates and can reboot devices, which needs a person with the devices.execute permission and '
  + "MFA. Ask them to make this change from the policy's Vendor updates tab. The assistant can still turn vendor "
  + 'updates off, remove a category or block an update (not on Dell).';

const OEM_UPDATES_AI_REFUSAL = JSON.stringify({ error: OEM_UPDATES_AI_REFUSAL_MESSAGE, code: 'oem_updates_execute_required' });

/**
 * #13202: an assistant never puts BitLocker suspension before restarts into
 * effect. Turning it on lets Breeze suspend BitLocker on Windows devices before
 * the restarts it sends, so they start without the startup PIN or key: that
 * needs a person with devices.execute + MFA, the same rule as vendor updates.
 * Turning it off is allowed.
 */
export const PATCH_BITLOCKER_AI_REFUSAL_MESSAGE =
  'The assistant cannot turn on BitLocker suspension before restarts. Turning it on, assigning or activating a '
  + "policy that has it on, removing a policy's own patch settings so its parent's take over, or removing an "
  + 'assignment, deactivating or deleting a policy, or removing its patch settings so that another policy with it '
  + 'on takes over all let Breeze suspend BitLocker on Windows devices '
  + 'before restarting them, which needs a person with the devices.execute permission and MFA. Ask them to make '
  + "this change from the policy's Patching tab or the Configuration Policies page. The assistant can still turn it off.";

const PATCH_BITLOCKER_AI_REFUSAL = JSON.stringify({ error: PATCH_BITLOCKER_AI_REFUSAL_MESSAGE, code: 'patch_bitlocker_execute_required' });

/**
 * An assistant never brings an enabled security agent into force: assigning or
 * activating a policy whose security_agents link enables a vendor, or removing
 * an override that restores one, installs it on devices, which needs a person
 * with devices.execute + MFA (the same rule as enabling the vendor itself).
 */
export const SECURITY_AGENTS_AI_REFUSAL_MESSAGE =
  'The assistant cannot assign or activate a policy that enables a security agent, or remove an override that '
  + 'restores one: that installs the agent on the devices the policy reaches, which needs a person with the '
  + "devices.execute permission and MFA. Ask them to make this change in the Breeze web app, on the Configuration "
  + 'Policies page.';

const SECURITY_AGENTS_AI_REFUSAL = JSON.stringify({ error: SECURITY_AGENTS_AI_REFUSAL_MESSAGE, code: 'security_agents_execute_required' });

/**
 * Runs the shared oem_updates link-write check with arming NOT authorized,
 * ahead of schema validation, against the settings in effect before the write.
 * Returns a tool result string, or null when the write may proceed.
 */
function oemUpdatesToolRefusal(featurePolicyId: unknown, previous: unknown, next: unknown): string | null {
  const check = checkOemUpdatesLinkWrite({
    featurePolicyId: featurePolicyId === undefined ? undefined : (featurePolicyId as string | null),
    previous,
    next,
    armAuthorized: false,
  });
  if (check.ok) return null;
  if (check.refusal.body.code === 'oem_updates_execute_required') return OEM_UPDATES_AI_REFUSAL;
  return JSON.stringify({ error: check.refusal.body.error, code: check.refusal.body.code });
}

/**
 * Refuses an assistant-authored automation action that asks to run a script
 * ELEVATED (#4888).
 *
 * `automation` inline settings are not schema-validated at this layer (they
 * are not in VALIDATED_INLINE_SETTINGS), so `actions` reaches
 * `normalizeAutomationActions` as an opaque record — and that function
 * tolerates `runAs: 'elevated'` on purpose, because it also runs over
 * already-stored rows every time an automation executes and must not take a
 * live automation offline.
 *
 * The result, without this guard, is a privilege hole with this PR's name on
 * it: `manage_policy_feature_link` is TIER 2 (auto-executes, audit only, no
 * human approval), so an assistant could author an automation action that runs
 * a script with full administrator/root privileges — while the very same
 * assistant calling `run_script` directly is held to `executeScriptSchema`,
 * which excludes 'elevated', AND to a Tier-3 human approval. An assistant must
 * not be able to reach through a config policy for a capability it is refused
 * head-on.
 *
 * Scope, stated plainly: this closes the ASSISTANT path only. A raw
 * `POST /automations` call still reaches the same tolerant
 * `normalizeAutomationActions` (`routes/automations.ts` types `actions` as
 * `z.unknown()`), because closing that safely needs to distinguish a NEWLY
 * SUBMITTED 'elevated' from one already stored on the row being edited — a
 * design decision, not a guard. Tracked as follow-up work on #4888; it is a
 * pre-existing gap, not one this change opens.
 */
function rejectElevatedAutomationActions(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;

  for (const item of items) {
    const actions = (item as { actions?: unknown } | null)?.actions;
    if (!Array.isArray(actions)) continue;
    for (const action of actions) {
      const candidate = action as { type?: unknown; runAs?: unknown } | null;
      if (candidate?.type !== 'run_script' || candidate.runAs === undefined || candidate.runAs === null) continue;
      if (candidate.runAs !== 'system' && candidate.runAs !== 'user') {
        return `A run_script automation action may set runAs to "system" or "user" only (got "${String(candidate.runAs)}"). Elevation is a property of the saved script, not something an automation action may request.`;
      }
    }
  }
  return null;
}

/**
 * The HTTP feature-link routes' automation gate (automationExecuteGate.ts) on
 * this door to the same write: an automation that runs a script, runs a command
 * or deploys software needs the calling user's devices:execute plus an
 * MFA-satisfied session, compared with the stored link exactly as the routes
 * compare. Without it the assistant would be a way around that gate. An
 * autonomous principal has no role of its own, so it is refused.
 */
async function automationExecuteToolRefusal(
  auth: AuthContext,
  previous: unknown,
  next: unknown,
): Promise<string | null> {
  if (!(await automationWriteActsOnDevicesBeyond(previous, next))) return null;
  return automationExecuteGrantRefusal(
    auth,
    'An automated run cannot add or change automations that run scripts or commands or deploy software. A person with the devices:execute permission must save this change.',
    AUTOMATION_EXECUTE_REQUIRED_MESSAGE,
  );
}

/**
 * #13622 (Strix, round 2): the same grant on the assistant's doors that widen
 * which devices a stored device-acting automation reaches: assigning the
 * policy, activating it, and removing an override that reverts to the parent's.
 * Called only once the door is known to widen that reach.
 */
function automationReachToolRefusal(auth: AuthContext): Promise<string | null> {
  return automationExecuteGrantRefusal(
    auth,
    'An automated run cannot assign, activate or change the inheritance of a policy whose automations run scripts or commands or deploy software. A person with the devices:execute permission must make this change.',
    AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE,
  );
}

/**
 * The calling user's devices:execute plus an MFA-satisfied session, read
 * uncached (these tools auto-execute, so a just-revoked grant must not count).
 * An autonomous principal has no role of its own, so it is refused.
 */
async function automationExecuteGrantRefusal(
  auth: AuthContext,
  principalMessage: string,
  userMessage: string,
): Promise<string | null> {
  if (isAutomationPrincipal(auth)) {
    return JSON.stringify({ error: principalMessage, code: AUTOMATION_EXECUTE_REQUIRED_CODE });
  }
  const perms = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  }, { bypassCache: true });
  const gate = checkAutomationExecuteAllowed(auth, perms ?? undefined, userMessage);
  return gate.allowed ? null : JSON.stringify(gate.body);
}

/**
 * #5511 W02: enabling HP CMSL warranty collection records an acceptance of
 * HP's licence, which the service will only stamp for an authenticated user —
 * and this tool never passes one. Map that refusal to a readable tool result:
 * left to safeHandler it would be scrubbed to the generic "the tool failed",
 * which tells the assistant neither why nor that a human must do it in the UI.
 * The message is a fixed literal authored in configurationPolicy.ts, so it
 * carries no driver or schema detail.
 */
function warrantyConsentRefusal(err: unknown): string | null {
  // #6960: the service backstop's refusal is a fixed, coded message; left to
  // safeHandler it would reach the model as the generic tool error.
  if (err instanceof SecurityAgentsLinkWriteError) {
    return err.code === 'security_agents_execute_required'
      ? JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE })
      : JSON.stringify({ error: err.message, code: err.code });
  }
  // #11070: same for the vendor updates backstop.
  if (err instanceof OemUpdatesLinkWriteError) {
    return err.code === 'oem_updates_execute_required'
      ? OEM_UPDATES_AI_REFUSAL
      : JSON.stringify({ error: err.message, code: err.code });
  }
  // #13202: and for the BitLocker suspension backstop.
  if (err instanceof PatchBitLockerLinkWriteError) return PATCH_BITLOCKER_AI_REFUSAL;
  if (!(err instanceof WarrantyConsentError)) return null;
  return JSON.stringify({
    error: `${err.message} Ask a user to switch it on from the policy's Warranty tab, where they accept HP's licence themselves.`,
  });
}

/**
 * Options for a policy status write: activating needs the tool caller's code
 * authority, and moving a policy that carries PAM settings into or out of the
 * active set needs its pam.manage_policy (the shared checks in
 * updateConfigPolicy). A write that sets no status reads none, so it is
 * resolved only when it is needed.
 */
async function policyInEffectOptions(status: string | undefined, auth: AuthContext) {
  return status !== undefined ? { codeAuthority: await codeAuthorityForToolCaller(auth) } : {};
}

/**
 * A configuration-policy door that brings a linked software policy's PAM
 * executable rules into force: the person behind the session needs
 * pam.manage_policy and MFA, the same rule as the routes and as the software
 * policy tools. An autonomous run is refused.
 */
async function executableRulesToolRefusal(auth: AuthContext, brings: boolean): Promise<string | null> {
  if (!brings) return null;
  const refusal = await aiCallerPamManagePolicyRefusal(auth, EXECUTABLE_RULES_REACH_MESSAGE);
  return refusal ? JSON.stringify(refusal) : null;
}

/**
 * The same doors for a software policy that uninstalls or installs software by
 * itself: the person behind the session needs devices.execute and MFA, the same
 * rule as the routes (automaticSoftwareChangeGate.ts). An autonomous run is refused.
 */
async function automaticSoftwareChangeToolRefusal(auth: AuthContext, change: AutomaticSoftwareChange | null): Promise<string | null> {
  if (!change) return null;
  const refusal = await aiCallerDevicesExecuteRefusal(auth, AUTOMATIC_SOFTWARE_CHANGE_REFUSALS[change]);
  return refusal ? JSON.stringify(refusal) : null;
}

/**
 * A configuration-policy door that writes a pam link, or brings one into
 * force on devices: the person behind the session needs pam.manage_policy and
 * MFA, the same rule as the routes (pamLinkGate.ts). An autonomous run is
 * refused.
 */
async function pamLinkToolRefusal(auth: AuthContext, carries: boolean): Promise<string | null> {
  if (!carries) return null;
  const refusal = await aiCallerPamManagePolicyRefusal(auth, PAM_LINK_MANAGE_POLICY_MESSAGE);
  return refusal ? JSON.stringify(refusal) : null;
}

/**
 * The refusal when taking this policy out of force (inactive or archived)
 * would hand its devices to another policy's PAM settings or the
 * organization's fallback: it is active now and carries a pam link (own or
 * inherited). Or (#13202) when handing its devices over could put another
 * policy's BitLocker suspension before restarts into effect. A policy the
 * caller cannot read is left to updateConfigPolicy's own "not found".
 */
async function deactivationRefusal(policyId: string, auth: AuthContext): Promise<string | null> {
  const current = await getConfigPolicy(policyId, auth);
  if (!current || current.status !== 'active') return null;
  const pamRefusal = await pamLinkToolRefusal(auth, policyCarriesPamLink(current));
  if (pamRefusal) return pamRefusal;
  if (await policyWithdrawalExposesPatchBitLocker(policyId)) return PATCH_BITLOCKER_AI_REFUSAL;
  return null;
}

/**
 * The refusal when changing this policy to active would bring installs into
 * force: it is not active now and its link in effect arms vendor updates
 * (#11070), has BitLocker suspension before restarts on (#13202), enables a security agent, or collects HP warranty data (#5511). A policy the caller cannot read is left
 * to updateConfigPolicy's own "not found". The same for executable rules and
 * PAM settings, judged on the person behind the session.
 */
async function activationRefusal(policyId: string, auth: AuthContext): Promise<string | null> {
  const current = await getConfigPolicy(policyId, auth);
  if (!current || current.status === 'active') return null;
  if (policyArmsOemUpdates(current)) return OEM_UPDATES_AI_REFUSAL;
  if (policyArmsPatchBitLocker(current)) return PATCH_BITLOCKER_AI_REFUSAL;
  if (policyArmsSecurityAgents(current)) return SECURITY_AGENTS_AI_REFUSAL;
  // #5511 W02: the same reading as checkAddArming.
  if (policyStartsHpCmslCollection(current)) {
    return JSON.stringify({
      error: `Policy "${current.name}" has HP warranty collection switched on, which installs HP software on the devices it reaches. Activating it requires a user with the devices:execute permission — ask them to activate it in the Breeze web app, on the Configuration Policies page.`,
      code: 'HP_CMSL_EXECUTE_REQUIRED',
    });
  }
  const executableRefusal = await executableRulesToolRefusal(auth, await policyBringsExecutableRules(current));
  if (executableRefusal) return executableRefusal;
  const softwareChangeRefusal = await automaticSoftwareChangeToolRefusal(auth, await policySoftwareChange(current));
  if (softwareChangeRefusal) return softwareChangeRefusal;
  return pamLinkToolRefusal(auth, policyCarriesPamLink(current));
}

/**
 * #13622 (Strix, round 2): the refusal, if any, for changing this policy to
 * active when that starts a device-acting automation running: it is not active
 * now and its automation link in effect (own, else inherited; an unreadable
 * parent fails closed) runs a script or command or deploys software. A policy
 * the caller cannot read is left to updateConfigPolicy's own "not found".
 */
async function activationAutomationRefusal(policyId: string, auth: AuthContext): Promise<string | null> {
  const current = await getConfigPolicy(policyId, auth);
  if (!current || current.status === 'active' || !policyRunsDeviceActingAutomation(current)) return null;
  return automationReachToolRefusal(auth);
}

/**
 * A file selection given only as top-level `paths` is copied to `targets.paths`,
 * which the schema requires and the backup worker reads first. As in the worker,
 * `targets.paths` wins when it names a folder.
 */
function withBackupTargetPaths(raw: unknown): unknown {
  const settings = raw as { paths?: unknown; targets?: { paths?: unknown } };
  const namesFolder = (paths: unknown) => Array.isArray(paths) && paths.some((p) => typeof p === 'string' && p.trim() !== '');
  if (!namesFolder(settings.paths) || namesFolder(settings.targets?.paths)) return raw;
  return { ...settings, targets: { ...settings.targets, paths: settings.paths } };
}

/** Which of the two backup schemas applies depends on what the link names, as on the HTTP route. */
async function backupSettingsEntry(featurePolicyId: string | null): Promise<(typeof VALIDATED_INLINE_SETTINGS)[string]> {
  const schema = await isBackupProfileReference(featurePolicyId) ? backupProfileLinkedInlineSettingsSchema : backupInlineSettingsSchema;
  return { schema, normalize: true };
}

/** `featurePolicyId`: what the link names after this save. */
async function validateInlineSettingsForFeature(
  featureType: string | undefined,
  raw: unknown,
  featurePolicyId: string | null,
): Promise<{ value: unknown } | { error: string; code?: string }> {
  if (featureType === 'automation') {
    const elevated = rejectElevatedAutomationActions(raw);
    if (elevated) return { error: elevated };
    // The trigger list's checks that need no stored state, as on the HTTP
    // route (#13837); the write path checks the rest.
    const trigger = automationSettingsTriggerError(raw);
    if (trigger) return { error: trigger.message, code: trigger.code };
  }

  const entry = featureType === 'backup' && raw
    ? await backupSettingsEntry(featurePolicyId)
    : featureType ? VALIDATED_INLINE_SETTINGS[featureType] : undefined;
  if (!entry || ((featureType !== 'containment' && featureType !== 'wake_on_lan') && (raw === undefined || raw === null))) return { value: raw };

  const parsed = entry.schema.safeParse(featureType === 'backup' ? withBackupTargetPaths(raw) : raw);
  if (!parsed.success) {
    // describeFirstZodIssue prefixes the field path AND unwraps `invalid_union`
    // into the offending sub-issue: a raw union issue is a bare "Invalid input"
    // that tells the model nothing about what to fix.
    const described = describeFirstZodIssue(parsed.error);
    if (!described) return { error: `Invalid ${featureType} inline settings.` };
    return { error: `Invalid ${featureType} inline settings — ${described}` };
  }
  // #11976: same refusal as the HTTP route; left to the service backstop it
  // would reach the model as the generic tool error.
  if (featureType === 'compliance') {
    const uncollectable = uncollectableComplianceRegistryPaths(raw);
    if (uncollectable.length > 0) return { error: uncollectableComplianceRegistryPathMessage(uncollectable[0]!) };
  }
  return { value: entry.normalize ? parsed.data : raw };
}

function safeHandler(
  toolName: string,
  fn: (input: Record<string, unknown>, auth: AuthContext) => Promise<string>
): (input: Record<string, unknown>, auth: AuthContext) => Promise<string> {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      // Fail closed: `message` may be a raw driver string (#2603).
      return JSON.stringify({
        error: sanitizeThrownToolError(`config-policy:${toolName}`, err),
      });
    }
  };
}

/**
 * RMM-QA-176 D9.3. Exported so the tests assert the SAME string the handler
 * returns, rather than a copy that can drift.
 */
export const MAINTENANCE_LINK_MACHINE_PRINCIPAL_DENIED =
  'Authoring a maintenance feature link suppresses monitoring and requires an interactive user session. API-key and OAuth-grant callers cannot perform this action.';
export const MAINTENANCE_LINK_FEATURE_TYPE_REQUIRED =
  'This feature link is a maintenance link. Re-issue the call with featureType: "maintenance" so the change routes through approval.';
export const CONTAINMENT_LINK_FEATURE_TYPE_REQUIRED =
  'This feature link is a containment link. Re-issue the call with featureType: "containment" so the change routes through approval.';

/** Per-feature inline settings reference, returned on demand by describe. */
export const POLICY_FEATURE_INLINE_SETTINGS_REFERENCE: Readonly<Record<ConfigFeatureType, string>> = {
  patch: `{ sources: ["os","third_party"], scheduleFrequency: "daily"|"weekly"|"monthly", scheduleTime: "02:00", scheduleDayOfWeek?: "tue", scheduleDayOfMonth?: 1, rebootPolicy: "never"|"if_required"|"always"|"maintenance_window" } for schedule/reboot only; set featurePolicyId → existing update ring UUID to attach approval behaviour. Approval (auto-approve severities, deferral) and per-app block/pin rules live on the linked Update Ring (manage_update_rings), not on the policy. Patch settings are replaced, not merged. rebootSuspendBitLocker (suspend BitLocker before restarts) is person-only: the assistant can keep it as stored or set it false, never turn it on.`,
  maintenance: `{ recurrence: "once"|"daily"|"weekly"|"monthly", windowStart?: "naive ISO-8601 local datetime for once (e.g. 2026-03-15T02:00) | HH:MM local time of day for daily/weekly/monthly (omitted, "" or null = 00:00; a blank windowStart never means the window is off). Never pass a Z-suffixed or offset-bearing instant for a recurring cadence — it is rejected and the window falls back to midnight.", dayOfWeek?: "sun"|"mon"|"tue"|"wed"|"thu"|"fri"|"sat", dayOfMonth?: 1-31, durationHours: 1-72, timezone: "America/New_York", suppressAlerts: true, suppressPatching: true, suppressAutomations: false, suppressScripts: false, rebootIfPending: false, notifyBeforeMinutes?: 15, notifyOnStart: true, notifyOnEnd: true }. weekly opens every dayOfWeek (default Sunday) and monthly on dayOfMonth (default the 1st; the last day of a shorter month), at windowStart in timezone. rebootIfPending: true reboots (after the usual reboot warning) Windows and Linux devices that report a pending reboot while the window is open. The check runs every 10 minutes and only reaches devices that are online during the window, so a laptop that is off or asleep then is not rebooted. macOS never reports a pending reboot. get_effective_configuration with includeSettings returns the resolved schedule (day, start time, next window) as effectiveSchedule.`,
  automation: `{ items: [{ name, enabled: true, triggerType: "schedule"|"event"|"manual", cronExpression?: "0 2 * * *", timezone?: "America/New_York", eventType?: ${POLICY_AUTOMATION_EVENT_TYPES.map((t) => `"${t}"`).join('|')}, triggers?: [{ kind: "schedule", cron: "0 2 * * *", timezone: "UTC" } | { kind: "event", eventType }] (at most 5: 3 schedules, one event per type; send either triggers or the triggerType fields, keep each trigger's id from a read), quietPeriodMinutes?: 0-1440 (default 60), actions: [{ type: "run_script"|"send_notification"|"create_alert"|"execute_command", scriptId?|channelId?|severity?|message?|command? }], onFailure: "stop"|"continue"|"notify" }] }`,
  event_log: `{ retentionDays: 30, maxEventsPerCycle: 100, collectCategories: ["security","hardware","application","system"], minimumLevel: "info"|"warning"|"error"|"critical", collectionIntervalMinutes: 15, rateLimitPerHour: 12000, applicationProviders: [] /* up to 20 extra Application-log Warning/Information providers; only the winning policy applies */ }`,
  compliance: `{ items: [{ name, enforcementLevel?: "monitor"|"warn"|"enforce" (default "monitor"; enforce also runs the rule's remediation), checkIntervalMinutes?: 60, rules: 1-50 of [ { type: "required_software", softwareName: "Contoso Agent" (case-insensitive name match against installed software), softwareVersion?: "7.0", versionOperator?: "any"|"eq"|"gte"|"gt"|"lte" (omit or "any" = presence only; any other operator REQUIRES softwareVersion; "gt" is evaluated as >=) } | { type: "prohibited_software", prohibitedName } | { type: "disk_space_minimum", minGb: number (minimum FREE space in GB), diskPath?: "C:" (default: every disk) } | { type: "os_version", osType?: "windows"|"macos"|"linux"|"any" (default "any"), minOsVersion?: "10.0.19045" } | { type: "registry_check", registryPath, registryValueName, registryExpectedValue? (omit = the value only has to exist) } | { type: "config_check", configFilePath, configKey, configExpectedValue? } ] }] }. Each rule may also carry description? and remediation?. A failing rule marks the device non-compliant (see configuration_policy_compliance). enforcementLevel "warn" and "enforce" also raise an alert per device (medium / high) that auto-resolves once the device is compliant again; "monitor" only reports. To be alerted when an app is missing or removed, use a required_software rule with enforcementLevel "warn", or a software_presence monitor (manage_monitor_definitions, condition { name, presence: "not_installed" }).`,
  security: `{ realTimeProtection: true, behavioralMonitoring: true, cloudLookup: true, scheduledScans: true, scanHour: "2", scanMinute: "0", scanDayOfWeek: "*", scanDayOfMonth: "*", autoQuarantine: true, notifyUser: true, blockUntrustedUsb: false, exclusions: [] }`,
  backup: `{ schedule: { frequency: "daily"|"weekly"|"monthly", time: "02:00", dayOfWeek?: 2 (0=Sunday..6=Saturday), dayOfMonth?: 1 (1..28), timezone?: "UTC" }, retention: { preset: "standard"|"extended"|"compliance"|"custom", retentionDays?: 30, maxVersions?: 5 }, paths: [], targets: { paths: ["/srv"] (file mode: at least one), excludes: [] }, backupMode: "file"|"hyperv"|"mssql"|"system_image", destinationConfigId?: "UUID", skipAppCaches?: true|false (file backups; absent = true, which adds the built-in application-cache folders to the exclusions) }. featurePolicyId → backup PROFILE UUID (manage_backup_profiles — "what to protect"), combined with inlineSettings { schedule, retention, destinationConfigId?, skipAppCaches? } (destination omitted = the device org's default destination). Legacy links with featurePolicyId → backup config UUID still work. Partner-wide policies may link partner-wide profiles; their destination always resolves per device org. Compression, encryption and notification flags are not persisted by configuration-policy backup settings.`,
  sensitive_data: `{ detectionClasses: ["credential","pci","phi","pii","financial"], includePaths: [], excludePaths: [], fileTypes: [], maxFileSizeBytes: 104857600, workers: 4, timeoutSeconds: 300, scheduleType: "manual"|"interval"|"cron", intervalMinutes?: 60, cron?: "...", timezone: "UTC" } (the schedule fields start no scan: scheduled scans run only from the policies of the Sensitive Data page)`,
  warranty: `{ enabled: true, warnDays: 90, criticalDays: 30 }`,
  helper: `{ enabled: true, showOpenPortal: true, showDeviceInfo: true, showRequestSupport: true, portalUrl?: "https://portal.example.com", assistantEnabled?: true, firstTab?: "home"|"assistant"|"requests"|"computer", firstRunNotice?: false, customLinks?: [{ label: "Service status", url: "https://status.example.com" }] }. The show* flags select tray items. The tray icon is always shown. enabled controls Breeze Assist. assistantEnabled controls the assistant inside it (default true). firstTab defaults to "home", firstRunNotice to false, and customLinks to an empty list. Supply up to eight HTTPS links with labels of 1–40 characters and URLs of up to 500 characters.`,
  pam: `inlineSettings {uacInterceptionEnabled: boolean} — Windows UAC elevation prompt capture (default false / opt-in: capture is OFF when no policy assigns this feature). PAM rules/approvals are managed separately in the /pam console, not via config policies.`,
  vulnerability: `inlineSettings {enabled: boolean} — per-device CVE correlation / vulnerability scanning (default false / opt-in: devices with no policy are NOT scanned). Findings appear in the /vulnerabilities console; correlation runs daily.`,
  device_lifecycle: `inlineSettings {purgeRemovedAfterDays: number|null} — permanently delete removed devices N days after removal (1..3650); null/absent = keep forever. Purge is IRREVERSIBLE: it destroys the device record and all of its history. A daily job applies it; devices whose agent uninstall is still queued are skipped until it completes. Closest level wins, so an org-level link with null opts that org out of a partner-wide window.`,
  remote_access: `{ webrtcDesktop: true, vncRelay: false, remoteTools: true, clipboardHostToViewer: true, clipboardViewerToHost: true, blankWallpaper: true (black out the wallpaper during remote desktop sessions; false leaves it as it is), enableProxy: false, defaultAllowedPorts: [80,443], autoEnableProxy: false, maxConcurrentTunnels: 5, idleTimeoutMinutes: 30, maxSessionDurationHours: 8 (whole hours, 1..12 — remote desktop sessions are hard-capped at 12h and "unlimited"/0 is rejected), sessionPromptMode?: "off"|"notify"|"consent", consentUnavailableBehavior?: "proceed"|"block", notifyOnSessionEnd?: true, showActiveIndicator?: true, technicianIdentityLevel?: "name_email"|"name"|"generic", allowUserEndSession?: true (the person at the device may end the session from the on-screen indicator, after a confirmation; default true) } — all fields optional; updates MERGE over the currently stored settings, so send only the fields to change. Unknown keys are stripped, never applied — use exactly these key names.`,
  onedrive_helper: `{ silentAccountConfig?, filesOnDemand?, kfmSilentOptIn?, kfmFolders? (Desktop/Documents/Pictures), kfmBlockOptOut?, tenantAssociationId?, restartOnChange?, libraries?: [{ libraryId, displayName, targetingMode (everyone|graph_group|local_ad_group), groupId?, groupName?, siteUrl? }] }`,
  software_policy: `Link-only: featurePolicyId → existing software policy UUID; no inlineSettings.`,
  peripheral_control: `Link-only: featurePolicyId → existing peripheral policy UUID; no inlineSettings.`,
  monitors: `{ items: [{ monitorId: "existing monitor definition UUID", enabled: true, overrides?: {}, sortOrder?: 0 }], inheritance: "cumulative"|"replace" (default "cumulative"), checkIntervalSeconds: 60 }. Check interval accepts 10–3600 seconds and controls agent service/process checks. Up to 200 attachments; create monitor definitions with manage_monitor_definitions before linking.`,
  hardware_monitoring: `{ enabled: true, pollIntervalMinutes: 10, diskHealthIntervalMinutes: 60 } — inline-only RAID and disk-health collection settings. All fields are optional; these are the defaults. enabled is boolean; pollIntervalMinutes is an integer in 5..60; diskHealthIntervalMinutes is an integer in 15..1440. Collection is enabled without a policy link. Attach hardware monitors separately for alerts.`,
  time_sync: `{ enforceNtp: false, ntpServers: [], pollIntervalMinutes: 60, timezone: { expected: 'site', pinnedTimezone: null, autoFix: false } } — inline-only domain-aware Windows time settings. Up to 5 NTP hosts, no flags or ports; at least one host when enforceNtp is true. pollIntervalMinutes is an integer in 15..1440. A pinned IANA timezone must have a Windows mapping and overrides the site timezone. Workgroup, Entra-only and forest-root PDC devices use manual peers; members, DCs and other PDCs use the domain hierarchy. Unknown roles are skipped. GPO wins. autoFix defaults to false.`,
  workload_inventory: `{ enabled: false, dockerEnabled: true, podmanEnabled: true, hypervEnabled: true, proxmoxEnabled: true, intervalMinutes: 60 } — inline-only workload inventory settings. enabled defaults to false (opt-in): runtimes are always detected, but containers and VMs are listed only when enabled is true and the runtime's own flag is true. Turning a runtime off deletes its listed workloads. intervalMinutes is an integer in 15..1440. Collection is read-only.`,
  security_agents: `{ version: 1, agents: [{ vendor: "huntress"|"sentinelone"|"controld"|"nextdns"|"bitdefender", enabled: boolean, platforms?: ["windows"|"macos"|"linux"] }] } — inline-only third-party security agent selection. Strict: no keys, tokens or other fields (per-customer keys come from the vendor integration). Each vendor at most once; agents: [] opts the assigned devices out. No featurePolicyId. This tool cannot enable a vendor (enabling installs software, which needs a person with devices.execute); it can only list vendors as disabled.`,
  oem_updates: `{ version: 1, enabled: false, schedule: { weekOfMonth: "first"|"second"|"third"|"fourth"|"last", dayOfWeek: "sun".."sat", windowStart: "HH:MM", windowHours: 1..8 }, catchUpNights: 0..14, reboot: "overnight"|"never", vendors: { dell?|surface?|hp?|lenovo?: { enabled: boolean, categories: { bios?, firmware?, driver?, application?: boolean }, blockedUpdateIds: [] (at most 200 unique IDs; Dell does not support blockedUpdateIds, so keep it [] for dell) } } } — inline-only vendor (Dell, Surface, HP, Lenovo) update schedule. Strict; every field but blockedUpdateIds is required. An absent vendor or category is off. A category whose rollout gate is still closed cannot be set true. No featurePolicyId. This tool cannot turn vendor updates on (on, a new category, overnight reboot, unblocking an update, assigning or activating a policy that has them on all need a person with devices.execute); it can turn them off, remove a category or block an update (not on Dell).`,
  wake_on_lan: `{ configureSettings: false, buttonMode: "verified"|"always" } — strict inline-only Wake-on-LAN setting. buttonMode "always" shows the Wake button on every offline device; "verified" shows it only where wake readiness is proven. configureSettings must be false (Breeze does not change WOL settings yet). No featurePolicyId.`,
  containment: `{ version: 1, extraAllow: [], defaultTtlHours: 72, deadManMinutes: 0, remoteRelay: true, requireSignedReleaseToken: false } — strict inline-only containment configuration, read when a device is isolated and on each heartbeat while it stays isolated (extraAllow, requireSignedReleaseToken, deadManMinutes; the isolation length and relay are chosen when isolation starts); version is required, other fields default as shown. No featurePolicyId. defaultTtlHours: integer 1..720; deadManMinutes: 0 or integer 15..1440. extraAllow: at most 32 strict { host? (DNS name), cidr?, proto: "tcp"|"udp"|"udp+tcp", ports: 1..16 unique integers 1..65535, label: trimmed 1..100 characters }; exactly one of host/cidr, no wildcard or localhost hosts, loopback networks, IPv4 prefixes shorter than /8, or IPv6 prefixes shorter than /32.`,
  system_protection: `{ beforePatching: true, beforeScripts: false, beforeSoftwareInstall: false, labelPrefix: 'Breeze' } — inline-only Windows System Restore checkpoint toggles. Strict: unknown keys are rejected, so there is no onFailure/abort setting. beforePatching defaults to true (matches existing agent behaviour); the other two default to false (opt-in). labelPrefix is 1..64 characters with no control characters. A checkpoint is best-effort and not a backup: Windows may throttle or later remove it.`,
};

const LINK_ONLY_FEATURE_TYPES = new Set<ConfigFeatureType>(['software_policy', 'peripheral_control']);
const FEATURE_POLICY_ID_HINTS: Partial<Record<ConfigFeatureType, string>> = {
  backup: 'featurePolicyId → backup PROFILE UUID (manage_backup_profiles — "what to protect"), combined with inlineSettings { schedule, retention, destinationConfigId?, skipAppCaches? }',
  patch: 'featurePolicyId → existing update ring UUID (approval deferral), combined with inlineSettings for schedule/reboot',
  software_policy: 'featurePolicyId → existing software policy UUID',
  peripheral_control: 'featurePolicyId → existing peripheral policy UUID',
};

/** Who owns a configuration policy a create would write (#1724, #6667). */
type ConfigPolicyCreateOwner = { partnerId: string } | { orgId: string };

/**
 * The owner of a `manage_configuration_policy` create, or the refusal its
 * handler returns. Shared by the handler and `validateBeforeFiling` (#11432),
 * so a create filed for approval resolves the same owner when it runs.
 *
 * A partner-owned ("all orgs") policy is owned by the caller's OWN partner,
 * never a client-supplied value, and needs full partner org access
 * (orgAccess 'all', or system scope): it pushes config to every org under the
 * partner, the same gate the HTTP route enforces. Otherwise the owner org comes
 * from `resolveWritableToolOrgId`, which never guesses one (#6667); its
 * ambiguous refusal names both owners the model can choose.
 */
function resolveConfigPolicyCreateOwner(input: Record<string, unknown>, auth: AuthContext): ConfigPolicyCreateOwner | { error: string } {
  if (!canMutateOrgWideGovernance(auth)) return { error: SITE_CEILING_WRITE_DENIED_MESSAGE };
  if (!input.name) return { error: 'name is required for create' };
  if (input.ownerScope === 'partner') {
    if (!auth.partnerId) return { error: 'Partner-wide policies require partner scope' };
    if (!canManagePartnerWidePolicies(auth)) {
      return { error: 'Partner-wide policies require full partner org access (orgAccess must be "all")' };
    }
    return { partnerId: auth.partnerId };
  }
  const resolved = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
  if (!resolved.orgId) return { error: withOwnerScopeOption(resolved.error ?? 'Organization context required') };
  return { orgId: resolved.orgId };
}

/** `validateBeforeFiling` for manage_configuration_policy: only a create's owner is judged. */
function validateConfigPolicyBeforeFiling(input: Record<string, unknown>, auth: AuthContext): PreFilingVerdict {
  if (input.action !== 'create') return { ok: true };
  const owner = resolveConfigPolicyCreateOwner(input, auth);
  return 'error' in owner ? { ok: false, error: owner.error } : { ok: true };
}

function retiredFeatureRefusal(featureType: string): string {
  return JSON.stringify({
    error: `Feature type "${featureType}" was retired by the alerting consolidation. Author the condition with manage_monitor_definitions and attach it to the policy with featureType "monitors".`,
    retiredFeatureType: featureType,
    useTool: 'manage_monitor_definitions',
  });
}

/**
 * #6745 (A-W05 follow-up): the per-feature `inlineSettings` jsonb is the bulk of
 * an effective-config result (one blob per feature type), and most questions
 * only need which policy won where. Settings are opt-in; `featureType` narrows
 * the result (and the inheritance chain) to one feature.
 */
function shapeEffectiveConfig(
  result: EffectiveConfiguration,
  opts: { featureType?: string; includeSettings: boolean },
  appliedRestrictions: AppliedRestrictions = {},
): Record<string, unknown> {
  const features: Record<string, unknown> = {};
  for (const [featureType, feature] of Object.entries(result.features)) {
    if (opts.featureType && featureType !== opts.featureType) continue;
    // `featureType` repeats the map key, and the inheritedFrom* pair is null
    // unless the link came from a parent policy — both dropped when redundant.
    const { inlineSettings, featureType: _key, inheritedFromPolicyId, inheritedFromPolicyName, sourceTargetId, ...rest } = feature;
    const inherited = inheritedFromPolicyId ? { inheritedFromPolicyId, inheritedFromPolicyName } : {};
    const hasInlineSettings = inlineSettings !== null && inlineSettings !== undefined
      && !(typeof inlineSettings === 'object' && Object.keys(inlineSettings as object).length === 0);
    // The compact default page drops sourceTargetId: inheritanceChain carries
    // the (level, target, policy) triple for every winning assignment, and one
    // id per feature type is what kept the page from fitting the chat budget.
    // #10397: a blank windowStart means midnight, not "never", and an absent
    // dayOfWeek / dayOfMonth (#9574) means Sunday / the 1st. Ship the schedule the evaluator runs beside them.
    // Described from the same inlineSettings blob shown next to it, so the two
    // can never contradict each other on the page.
    const effectiveSchedule = opts.includeSettings && featureType === 'maintenance'
      ? describeMaintenanceSchedule(inlineSettings)
      : null;
    features[featureType] = opts.includeSettings
      ? { ...rest, sourceTargetId, ...inherited, inlineSettings, ...(effectiveSchedule ? { effectiveSchedule } : {}) }
      : { ...rest, ...inherited, hasInlineSettings };
  }
  const inheritanceChain = opts.featureType
    ? result.inheritanceChain.filter((entry) => (entry.featureTypes as string[]).includes(opts.featureType!))
    : result.inheritanceChain;
  // A row that only restricts the device (never grants): named on every page,
  // with the settings the device actually gets when settings are asked for.
  const restrictions: Record<string, unknown> = {};
  for (const [featureType, restriction] of Object.entries(appliedRestrictions)) {
    if (!restriction || (opts.featureType && featureType !== opts.featureType)) continue;
    const { appliedSettings, ...source } = restriction;
    // Why everything is off is shown on every page, not only with includeSettings.
    const unreadable = appliedSettings.restrictionUnreadable === true;
    restrictions[featureType] = {
      ...source,
      note: featureType === 'peripheral_control'
        ? 'Assigned through a group the device does not run in (it waits for admission or was dismissed, or the group is refused), so it applies only to the device classes where it is at least as strict as the winner above. peripheralClasses is the device\'s rule per class, as the device gets it (fromRestriction: from this policy).'
          + (restriction.appliesAfterAdmission ? ' It applies in full once a person admits the device to the group.' : '')
        : 'Assigned through a group keyed on details the device reports, so it only restricts: the device gets the stricter of this policy and the winner above (appliedSettings, with includeSettings).',
      ...(unreadable
        ? {
            restrictionUnreadable: true,
            unreadableNote: featureType === 'remote_access'
              ? 'The restricting policy\'s settings could not be read, so every remote capability is off for this device until the policy is saved again.'
              : 'The restricting policy\'s settings could not be read, so the device gets its most isolating settings until the policy is saved again.',
          }
        : {}),
      ...(opts.includeSettings ? { appliedSettings } : {}),
    };
  }
  return {
    deviceId: result.deviceId,
    features,
    ...(Object.keys(restrictions).length > 0 ? { restrictions } : {}),
    inheritanceChain,
    ...(opts.includeSettings
      ? {}
      : { settingsOmitted: true, note: 'Inline settings omitted. Call again with includeSettings=true (and featureType to narrow) to read them.' }),
  };
}

export function registerConfigPolicyTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // 1. list_configuration_policies — Tier 1 (read)
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'configuration policies, bundled feature settings, policy status and linked feature types',
    definition: {
      name: 'list_configuration_policies',
      description: 'List available configuration policies (bundled feature settings) visible to the caller — organization-owned policies plus, for partner-scoped callers, partner-wide ("all orgs") policies. Shows policy name, status, and linked feature types.',
      input_schema: {
        type: 'object' as const,
        properties: {
          status: { type: 'string', enum: ['active', 'inactive', 'archived'], description: 'Filter by status' },
          ...pageParamSchema(20, 100),
        },
      },
    },
    handler: safeHandler('list_configuration_policies', async (input, auth) => {
      // A-W05 (5c follow-up): 25 realistic rows overflowed 8 000 raw chars
      // (9 048) once every uuid/timestamp column and featureTypes were
      // spelled out; 20 rows measured 7 253 — default lowered accordingly.
      const page = readPageArgs('list_configuration_policies', input, { defaultLimit: 20, maxLimit: 100 });
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      const { limit, offset, fingerprint } = page;

      const conditions: SQL[] = [];
      // Dual-axis visibility (#1724), under the read rule (W03a): the
      // MSP-managed policies that apply to one of the caller's orgs, and every
      // one of them for a full-access partner. policyReadCondition is the same
      // reader GET /configuration-policies uses.
      const oc = policyReadCondition(auth);
      if (oc) conditions.push(oc);
      if (typeof input.status === 'string') {
        conditions.push(eq(configurationPolicies.status, input.status as 'active' | 'inactive' | 'archived'));
      }

      // A-W05 (5c): over-fetch by one to report hasMore/nextCursor without a
      // separate COUNT.
      const rows = await db
        .select()
        .from(configurationPolicies)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(configurationPolicies.updatedAt), desc(configurationPolicies.id))
        .limit(limit + 1)
        .offset(offset);

      // Get feature link counts per policy
      const policyIds = rows.map((r) => r.id);
      const links = policyIds.length > 0
        ? await db
            .select({
              configPolicyId: configPolicyFeatureLinks.configPolicyId,
              featureType: configPolicyFeatureLinks.featureType,
            })
            .from(configPolicyFeatureLinks)
            .where(and(
              inArray(configPolicyFeatureLinks.configPolicyId, policyIds),
              notInArray(configPolicyFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
            ))
        : [];

      const linksByPolicy = new Map<string, string[]>();
      for (const link of links) {
        const types = linksByPolicy.get(link.configPolicyId) ?? [];
        types.push(link.featureType);
        linksByPolicy.set(link.configPolicyId, types);
      }

      const policiesWithFeatures = rows.map((p) => ({
        ...p,
        featureTypes: linksByPolicy.get(p.id) ?? [],
      }));

      return JSON.stringify(pageEnvelope({ key: 'policies', items: policiesWithFeatures, limit, offset, fingerprint }));
    }),
  });

  // 2. get_effective_configuration — Tier 1 (read)
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'device effective configuration, winning policies and inheritance across partner, organization, site and group',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_effective_configuration',
      description: 'Resolve the effective configuration for a device across the policy hierarchy (device > group > site > org > partner). Returns the winning policy per feature type with the inheritance chain. Inline settings omitted unless includeSettings=true (narrow with featureType).',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID to resolve configuration for' },
          featureType: { type: 'string', enum: [...CONFIG_FEATURE_TYPES], description: 'Only this feature type (default: all)' },
          includeSettings: { type: 'boolean', description: 'Include each winning feature\'s inlineSettings (default false)' },
        },
        required: ['deviceId'],
      },
    },
    handler: safeHandler('get_effective_configuration', async (input, auth) => {
      const deviceId = input.deviceId as string;
      const resolved = await resolveEffectiveConfig(deviceId, auth);
      if (!resolved) return JSON.stringify({ error: 'Device not found or access denied' });
      const result = await projectEffectiveConfigForAuth(resolved, auth);
      return JSON.stringify(shapeEffectiveConfig(result, {
        featureType: typeof input.featureType === 'string' ? input.featureType : undefined,
        includeSettings: input.includeSettings === true,
      }, await describeAppliedRestrictions(result)));
    }),
  });

  // 3. preview_configuration_change — Tier 1 (read)
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'configuration assignment changes, current versus proposed device settings preview',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'preview_configuration_change',
      description: 'Preview how adding or removing configuration policy assignments would change the effective configuration for a device. Returns current vs proposed effective config.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          add: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                configPolicyId: { type: 'string', description: 'Configuration policy UUID' },
                level: { type: 'string', enum: ['partner', 'organization', 'site', 'device_group', 'device'], description: 'Assignment level' },
                targetId: { type: 'string', description: 'Target UUID at the given level' },
                priority: { type: 'number', description: 'Priority (lower = higher)' },
              },
              required: ['configPolicyId', 'level', 'targetId'],
            },
            description: 'Assignments to add',
          },
          remove: {
            type: 'array',
            items: { type: 'string' },
            description: 'Assignment UUIDs to remove',
          },
        },
        required: ['deviceId'],
      },
    },
    handler: safeHandler('preview_configuration_change', async (input, auth) => {
      const deviceId = input.deviceId as string;
      const changes = {
        add: input.add as any[] | undefined,
        remove: input.remove as string[] | undefined,
      };

      let result;
      try {
        result = await previewEffectiveConfig(deviceId, changes, auth);
      } catch (err) {
        // An added policy the caller may not read (W03a).
        if (err instanceof PolicyNotReadableError) {
          return JSON.stringify({ error: 'Configuration policy not found or access denied' });
        }
        throw err;
      }
      if (!result) return JSON.stringify({ error: 'Device not found or access denied' });
      return JSON.stringify({
        current: result.current && await projectEffectiveConfigForAuth(result.current, auth),
        proposed: result.proposed && await projectEffectiveConfigForAuth(result.proposed, auth),
      });
    }),
  });

  // 4. apply_configuration_policy — Tier 2 (write)
  registerTool({
    tier: 2,
    domain: 'security',
    searchHint: 'configuration policy assignments to partners, organizations, sites, device groups or devices',
    definition: {
      name: 'apply_configuration_policy',
      description: 'Assign a configuration policy to a partner, organization, site, device group or device; filter by role or OS. Only partner-owned policies allow partner-level assignment. Org-owned policies require organization/site/device_group/device level.',
      input_schema: {
        type: 'object' as const,
        properties: {
          configPolicyId: { type: 'string', description: 'Configuration policy UUID' },
          level: { type: 'string', enum: ['partner', 'organization', 'site', 'device_group', 'device'], description: 'Assignment level' },
          targetId: { type: 'string', description: 'Target UUID; required for organization/site/device_group/device. Omit for partner level: target is the policy owner.' },
          priority: { type: 'number', description: 'Priority (lower = higher priority, default 0)' },
          roleFilter: { type: 'array', items: { type: 'string' }, description: 'Only apply to devices with these roles (e.g. ["workstation","server"]). Omit for all roles.' },
          osFilter: { type: 'array', items: { type: 'string' }, description: 'Only apply to devices with these OS types (e.g. ["windows","macos","linux"]). Omit for all OS.' },
        },
        required: ['configPolicyId', 'level'],
      },
    },
    handler: safeHandler('apply_configuration_policy', async (input, auth) => {
      const mfaError = mfaGatedToolError('apply_configuration_policy', undefined, auth);
      if (mfaError) return mfaError;

      // Dual-axis reader so a partner-scoped caller can reach a partner-OWNED
      // policy (org_id NULL) to assign it — auth.orgCondition alone hid these.
      const conditions: SQL[] = [eq(configurationPolicies.id, input.configPolicyId as string)];
      const oc = policyAccessCondition(auth);
      if (oc) conditions.push(oc);

      const [policy] = await db.select().from(configurationPolicies).where(and(...conditions)).limit(1);
      if (!policy) return JSON.stringify({ error: 'Configuration policy not found or access denied' });

      // Partner-owned policies (org_id NULL) are the partner library (#2280).
      // ANY assignment on one — at any level, not just 'partner' — pushes
      // config into orgs the caller may not fully control, so all writes
      // require full partner org access. Mirrors the HTTP route's gate
      // (routes/configurationPolicies/assignments.ts).
      if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
        return JSON.stringify({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
      }

      // At the partner level the target is the partner itself, derived
      // server-side — never from a client-supplied value (#1724). It's the
      // policy's own partner (or the caller's, for a fresh partner-owned
      // policy). An org-owned policy also reaches this block, but its
      // auth.partnerId fallback target is rejected downstream by
      // validateAssignmentTarget, so the fallback only ever serves partner-owned
      // policies.
      let targetId = input.targetId as string;
      if (input.level === 'partner') {
        const derived = policy.partnerId ?? auth.partnerId;
        if (!derived) {
          return JSON.stringify({ error: 'Partner-wide assignments require partner scope' });
        }
        targetId = derived;
      }
      if (!targetId) {
        return JSON.stringify({ error: 'targetId is required for this assignment level' });
      }

      const targetValidation = await validateAssignmentTarget(
        { orgId: policy.orgId, partnerId: policy.partnerId },
        input.level as any,
        targetId
      );
      if (!targetValidation.valid) {
        return JSON.stringify({ error: targetValidation.error });
      }

      // Site sub-axis (SR5-07): RLS does not enforce the site allowlist, so a
      // site-restricted caller must be blocked from assigning to org/partner
      // targets or to a site/group/device outside their allowed sites.
      const siteAuth = await authorizeAssignmentTarget(auth, input.level as any, targetId);
      if (!siteAuth.valid) {
        return JSON.stringify({ error: siteAuth.error });
      }

      // #12594: same rule as the route's checkAddLevel (assignmentGates.ts):
      // the policy's OWN helper link (not the parent's) carrying branding
      // refuses a site, device group or device assignment.
      const ownLinks = await listFeatureLinks(policy.id);
      const policyHasBranding = ownLinks.some((l) => l.featureType === 'helper' && hasHelperBranding(l.inlineSettings));
      if (!assignmentWriteAllowed(input.level as string, policyHasBranding)) {
        return JSON.stringify({ error: HELPER_BRANDING_ASSIGNMENT_REFUSAL });
      }

      // #5511 W02 (contract D4): assigning a policy whose effective warranty
      // link collects is how HP CMSL collection REACHES devices — the HTTP
      // route gates that on devices:execute + MFA, because it installs HP
      // software on every HP endpoint the assignment covers. This tool is
      // Tier 2 (auto-executes, no approval), so it refuses rather than widen
      // collection: an assistant can no more spread it than switch it on.
      if (await policyEffectivelyEnablesHpCmslCollection(policy.id)) {
        return JSON.stringify({
          error: `Policy "${policy.name}" has HP warranty collection switched on, which installs HP software on the devices it reaches. Assigning it requires a user with the devices:execute permission — ask them to assign it in the Breeze web app, on the Configuration Policies page.`,
        });
      }

      // #11070: same door for vendor updates. An unresolvable parent reads as
      // armed (policyEffectivelyArmsOemUpdates fails closed).
      if (await policyEffectivelyArmsOemUpdates(policy.id)) return OEM_UPDATES_AI_REFUSAL;

      // #13202: same door for BitLocker suspension before restarts (own patch
      // link, else inherited; an unresolvable parent reads as on).
      if (await policyEffectivelyArmsPatchBitLocker(policy.id)) return PATCH_BITLOCKER_AI_REFUSAL;

      // Same door for security agents: an enabled vendor in effect (own, else
      // inherited; an unresolvable parent reads as enabled) installs on every
      // device the assignment reaches.
      if (await policyEffectivelyArmsSecurityAgents(policy.id)) return SECURITY_AGENTS_AI_REFUSAL;

      // A linked software policy whose executable rules are in force decides
      // elevation requests on every device the assignment reaches.
      const executableRefusal = await executableRulesToolRefusal(auth, await policyEffectivelyLinksExecutableRules(policy.id));
      if (executableRefusal) return executableRefusal;
      // One that uninstalls or installs software by itself does so on every device there.
      const softwareChangeRefusal = await automaticSoftwareChangeToolRefusal(auth, await policyEffectiveSoftwareChange(policy.id));
      if (softwareChangeRefusal) return softwareChangeRefusal;

      // A pam link in effect (own, else inherited; an unresolvable parent
      // reads as carrying one) decides elevation capture on every device the
      // assignment reaches.
      const pamRefusal = await pamLinkToolRefusal(auth, await policyEffectivelyCarriesPamLink(policy.id));
      if (pamRefusal) return pamRefusal;

      // #13622 (Strix, round 2): the same door for a device-acting automation
      // (own, else inherited; fails closed). Unlike the two above, which this
      // tier-2 tool refuses outright, it takes the same grant as this
      // assistant's automation link write: the user's devices:execute + MFA.
      if (await policyEffectivelyRunsDeviceActingAutomation(policy.id)) {
        const refusal = await automationReachToolRefusal(auth);
        if (refusal) return refusal;
      }

      // Same notice the assignment routes return: a device group that is
      // refused, for another reason than a pending review, never grants an
      // execution-gated feature. Worked out before the write.
      const warnings = await selfReportedGroupAssignmentWarnings(input.configPolicyId as string, [
        { level: String(input.level), targetId },
      ], auth);

      // assignPolicy returns null (instead of throwing) on a duplicate — see
      // the comment on its onConflictDoNothing insert in configurationPolicy.ts
      // for why the raised-violation catch pattern doesn't work inside this
      // tool call's withDbAccessContext transaction.
      // A policy that runs a script, a command or a software deployment needs
      // the caller's authority to author that code (the shared check in
      // assignPolicy). An autonomous agent or flow run holds none.
      let assignment: Awaited<ReturnType<typeof assignPolicy>>;
      try {
        assignment = await assignPolicy(
          input.configPolicyId as string,
          input.level as any,
          targetId,
          Number(input.priority) || 0,
          auth.user.id,
          (input.roleFilter as string[] | undefined),
          (input.osFilter as string[] | undefined),
          undefined,
          { codeAuthority: await codeAuthorityForToolCaller(auth) },
        );
      } catch (err) {
        if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
        if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
        throw err;
      }

      if (!assignment) {
        return JSON.stringify({ error: 'This policy is already assigned to this target at this level' });
      }

      return JSON.stringify({
        success: true,
        message: `Policy "${policy.name}" assigned to ${input.level} ${targetId}`,
        assignmentId: assignment.id,
        ...(warnings.length > 0 ? { warnings: warnings.map((w) => w.message) } : {}),
      });
    }),
  });

  // 5. remove_configuration_policy_assignment — Tier 2 (write)
  registerTool({
    tier: 2,
    domain: 'security',
    searchHint: 'configuration policy assignment removal and inherited setting reversal',
    definition: {
      name: 'remove_configuration_policy_assignment',
      description: 'Remove a configuration policy assignment, undoing its effect on the target and all devices beneath it in the hierarchy.',
      input_schema: {
        type: 'object' as const,
        properties: {
          assignmentId: { type: 'string', description: 'The assignment UUID to remove' },
        },
        required: ['assignmentId'],
      },
    },
    handler: safeHandler('remove_configuration_policy_assignment', async (input, auth) => {
      const mfaError = mfaGatedToolError('remove_configuration_policy_assignment', undefined, auth);
      if (mfaError) return mfaError;

      // Verify the assignment belongs to a policy the caller can see. The
      // dual-axis reader keeps partner-OWNED policies (org_id NULL) reachable
      // for partner-scoped callers; policyOrgId is selected so the partner-wide
      // write gate below can fire.
      const conditions: SQL[] = [eq(configPolicyAssignments.id, input.assignmentId as string)];
      const oc = policyAccessCondition(auth);
      if (oc) conditions.push(oc);

      const [assignment] = await db
        .select({
          id: configPolicyAssignments.id,
          configPolicyId: configPolicyAssignments.configPolicyId,
          policyName: configurationPolicies.name,
          policyOrgId: configurationPolicies.orgId,
          level: configPolicyAssignments.level,
          targetId: configPolicyAssignments.targetId,
        })
        .from(configPolicyAssignments)
        .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
        .where(and(...conditions))
        .limit(1);

      if (!assignment) return JSON.stringify({ error: 'Assignment not found' });

      // Any assignment on a partner-owned library policy (#2280) — partner-level
      // (all orgs) or a narrower org/site/group/device row — is a partner-wide-
      // access capability: the delete may strip config from one org or every org
      // under the partner. Same blast radius as assigning, so the same gate applies.
      if (assignment.policyOrgId === null && !canManagePartnerWidePolicies(auth)) {
        return JSON.stringify({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
      }

      // Site sub-axis (SR5-07): re-check against the stored target so a
      // site-restricted caller can't remove an assignment reaching a site,
      // group, or device outside their allowlist (RLS does not enforce site).
      const siteAuth = await authorizeAssignmentTarget(auth, assignment.level as any, assignment.targetId);
      if (!siteAuth.valid) {
        return JSON.stringify({ error: siteAuth.error });
      }

      // PAM: removing an assignment of a policy that carries a pam link (own
      // or inherited; an unresolvable parent reads as carrying one) hands its
      // devices to the next policy's settings or the organization's fallback.
      const pamRefusal = await pamLinkToolRefusal(auth, await policyEffectivelyCarriesPamLink(assignment.configPolicyId));
      if (pamRefusal) return pamRefusal;

      // #13202: removing the assignment hands its devices' patch settings to
      // the next policy in line. When that could put BitLocker suspension
      // before restarts into effect (a policy that can take over has it on and
      // the removed one did not), the assistant is refused. "Next in line" is
      // taken conservatively: any active policy assigned where it can take
      // over (see assignmentRemovalExposesPatchBitLocker). A person's removal
      // is never gated.
      if (await assignmentRemovalExposesPatchBitLocker({
        configPolicyId: assignment.configPolicyId,
        level: assignment.level,
        targetId: assignment.targetId,
      })) {
        return PATCH_BITLOCKER_AI_REFUSAL;
      }

      let deleted: Awaited<ReturnType<typeof unassignPolicy>>;
      try {
        deleted = await unassignPolicy(input.assignmentId as string, assignment.configPolicyId, {
          codeAuthority: await codeAuthorityForToolCaller(auth),
        });
      } catch (err) {
        if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
        // The next policy in line runs code the caller may not author.
        if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
        throw err;
      }
      if (!deleted) return JSON.stringify({ error: 'Assignment not found' });

      return JSON.stringify({
        success: true,
        message: `Removed "${assignment.policyName}" assignment from ${assignment.level} ${assignment.targetId}`,
      });
    }),
  });

  // 6. get_configuration_policy — Tier 1 (read)
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'configuration policy details, bundled feature links and assignments',
    definition: {
      name: 'get_configuration_policy',
      description: 'Get a single configuration policy by ID with its feature links (bundled feature settings) and assignment count.',
      input_schema: {
        type: 'object' as const,
        properties: {
          policyId: { type: 'string', description: 'Configuration policy UUID' },
        },
        required: ['policyId'],
      },
    },
    handler: safeHandler('get_configuration_policy', async (input, auth) => {
      const policyId = input.policyId as string;
      // The read predicate (W03a), as GET /configuration-policies/:id uses.
      const policy = await getConfigPolicy(policyId, auth, { access: 'read' });
      if (!policy) return JSON.stringify({ error: 'Configuration policy not found or access denied' });

      const featureLinks = projectFeatureLinksForReader(await listFeatureLinks(policyId), policy.orgId, auth);
      const assignments = await listAssignments(policyId);

      return JSON.stringify({
        policy,
        featureLinks,
        // The honest total (plan D2). The rows go through the same filter as
        // GET /:id/assignments: the caller's organizations, then its site and
        // device ceiling.
        assignmentCount: assignments.length,
        assignments: await filterLegibleAssignments(auth, policy, assignments),
      });
    }),
  });

  // 7. manage_configuration_policy — Tier 1 base, action-escalated
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'configuration policies: create, update, activate, deactivate, delete',
    definition: {
      name: 'manage_configuration_policy',
      description: 'Manage bundled feature settings. Partner ownership requires full partner org access; policies apply to no orgs until assigned via apply_configuration_policy. Organization ownership is the default. Actions: create, update, activate, deactivate, delete.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'activate', 'deactivate', 'delete'], description: 'The action to perform' },
          policyId: { type: 'string', description: 'Configuration policy UUID (required for update/activate/deactivate/delete)' },
          name: { type: 'string', description: 'Policy name (required for create)' },
          description: { type: 'string', description: 'Policy description' },
          status: { type: 'string', enum: ['active', 'inactive', 'archived'], description: 'Policy status (for create/update)' },
          ownerScope: { type: 'string', enum: ['organization', 'partner'], description: CONFIG_POLICY_OWNER_SCOPE_DESCRIPTION },
          orgId: { type: 'string', description: CONFIG_POLICY_ORG_ID_DESCRIPTION },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_configuration_policy', async (input, auth) => {
      const mfaError = mfaGatedToolError('manage_configuration_policy', input.action as string | undefined, auth);
      if (mfaError) return mfaError;

      if (!canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      const action = input.action as string;

      if (action === 'create') {
        // The same owner `validateBeforeFiling` judged before any approval card.
        const owner = resolveConfigPolicyCreateOwner(input, auth);
        if ('error' in owner) return JSON.stringify({ error: owner.error });

        // Partner-wide ("all orgs") policy (#1724), owned by the caller's own
        // partner (see resolveConfigPolicyCreateOwner).
        if ('partnerId' in owner) {
          // Duplicate-name check within the partner's own partner-wide policies.
          const [existing] = await db.select({ id: configurationPolicies.id, status: configurationPolicies.status })
            .from(configurationPolicies)
            .where(and(
              eq(configurationPolicies.partnerId, owner.partnerId),
              eq(configurationPolicies.name, input.name as string),
            ))
            .limit(1);
          if (existing) {
            return JSON.stringify({
              error: `A partner-wide configuration policy named "${input.name}" already exists (id: ${existing.id}, status: ${existing.status}). Use get_configuration_policy to view it, or choose a different name.`,
            });
          }

          const policy = await createConfigPolicy({ partnerId: owner.partnerId }, {
            name: input.name as string,
            description: input.description as string | undefined,
            status: (input.status as 'active' | 'inactive' | 'archived') ?? 'active',
          }, auth.user.id);

          // Library model (#2280): partner-owned policies are created EMPTY —
          // no auto-seeded assignment. It's applied to orgs later via explicit
          // apply_configuration_policy calls (partner-wide, or a subset of
          // orgs). Mirrors the HTTP create route
          // (routes/configurationPolicies/crud.ts), which stopped auto-seeding
          // the partner-level assignment for the same reason.
          return JSON.stringify({ success: true, policy });
        }

        // Never `accessibleOrgIds[0]` (#6667): the resolver refused rather than guessed.
        const orgId = owner.orgId;

        // Check for duplicate name in same org
        const [existing] = await db.select({ id: configurationPolicies.id, status: configurationPolicies.status })
          .from(configurationPolicies)
          .where(and(
            eq(configurationPolicies.orgId, orgId),
            eq(configurationPolicies.name, input.name as string),
          ))
          .limit(1);
        if (existing) {
          return JSON.stringify({
            error: `A configuration policy named "${input.name}" already exists (id: ${existing.id}, status: ${existing.status}). Use get_configuration_policy to view it, or choose a different name.`,
          });
        }

        const policy = await createConfigPolicy({ orgId }, {
          name: input.name as string,
          description: input.description as string | undefined,
          status: (input.status as 'active' | 'inactive' | 'archived') ?? 'active',
        }, auth.user.id);

        return JSON.stringify({ success: true, policy });
      }

      if (action === 'update') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required for update' });
        // Owner fields are create-only. Dropping them and reporting success told
        // the model a move had happened when nothing changed (#6668).
        if (input.orgId !== undefined || input.ownerScope !== undefined) {
          return JSON.stringify({
            error: 'A policy owner cannot be changed; create a new policy in the target organization instead.',
          });
        }
        const updates: { name?: string; description?: string; status?: 'active' | 'inactive' | 'archived' } = {};
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.description === 'string') updates.description = input.description;
        if (typeof input.status === 'string') updates.status = input.status as 'active' | 'inactive' | 'archived';
        if (Object.keys(updates).length === 0) {
          return JSON.stringify({ error: 'Nothing to update: supply at least one of name, description, status.' });
        }
        if (updates.status === 'active') {
          const refusal = await activationRefusal(input.policyId as string, auth);
          if (refusal) return refusal;
        } else if (updates.status !== undefined) {
          const refusal = await deactivationRefusal(input.policyId as string, auth);
          if (refusal) return refusal;
        }
        if (updates.status === 'active') {
          const refusal = await activationAutomationRefusal(input.policyId as string, auth);
          if (refusal) return refusal;
        }

        let updated: Awaited<ReturnType<typeof updateConfigPolicy>>;
        try {
          updated = await updateConfigPolicy(input.policyId as string, updates, auth, undefined, await policyInEffectOptions(updates.status, auth));
        } catch (err) {
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          throw err;
        }
        if (!updated) return JSON.stringify({ error: 'Configuration policy not found or access denied' });
        return JSON.stringify({ success: true, policy: updated });
      }

      if (action === 'activate' || action === 'deactivate') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
        const newStatus = action === 'activate' ? 'active' : 'inactive';
        const refusal = newStatus === 'active'
          ? await activationRefusal(input.policyId as string, auth)
          : await deactivationRefusal(input.policyId as string, auth);
        if (refusal) return refusal;
        if (newStatus === 'active') {
          const automationRefusal = await activationAutomationRefusal(input.policyId as string, auth);
          if (automationRefusal) return automationRefusal;
        }
        let updated: Awaited<ReturnType<typeof updateConfigPolicy>>;
        try {
          updated = await updateConfigPolicy(input.policyId as string, { status: newStatus }, auth, undefined, await policyInEffectOptions(newStatus, auth));
        } catch (err) {
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          throw err;
        }
        if (!updated) return JSON.stringify({ error: 'Configuration policy not found or access denied' });
        return JSON.stringify({ success: true, message: `Policy "${updated.name}" ${action}d`, policy: updated });
      }

      if (action === 'delete') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required for delete' });
        // PAM: deleting a policy that carries a pam link (own or inherited)
        // hands its devices to the next policy's settings or the
        // organization's fallback. A policy the caller cannot read is left to
        // deleteConfigPolicy's own "not found".
        const toDelete = await getConfigPolicy(input.policyId as string, auth);
        if (toDelete) {
          const refusal = await pamLinkToolRefusal(auth, policyCarriesPamLink(toDelete));
          if (refusal) return refusal;
          // #13202: every assignment stops applying, so each target goes to
          // the next policy in line; refused when that could put BitLocker
          // suspension before restarts into effect.
          if (await policyWithdrawalExposesPatchBitLocker(input.policyId as string)) return PATCH_BITLOCKER_AI_REFUSAL;
        }
        let deleted;
        try {
          deleted = await deleteConfigPolicy(input.policyId as string, auth, { codeAuthority: await codeAuthorityForToolCaller(auth) });
        } catch (err) {
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          // The next policy in line runs code the caller may not author.
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          // Without this branch safeHandler would flatten an actionable refusal
          // into "Operation failed. Check server logs for details.", leaving the
          // model with no way to know WHY or what to do next (#5080).
          if (err instanceof PolicyHasChildrenError) {
            // The children list is EMPTY for the lost-race variant (a child was
            // created between the pre-check and the DELETE, caught by the FK).
            // Rendering the generic message there would read "0 policy/policies
            // inherit from it" while still refusing — self-contradicting, and it
            // hides the one fact that matters: a retry may now behave differently.
            if (err.children.length === 0) {
              return JSON.stringify({
                error: 'Cannot delete this configuration policy: another policy started inheriting from it just now. Re-check its child policies and retry.',
              });
            }
            const names = err.children.map((c) => `"${c.name}" (${c.id})`).join(', ');
            return JSON.stringify({
              error: `Cannot delete this configuration policy: ${err.children.length} policy/policies inherit from it — ${names}. Delete or re-create those first.`,
            });
          }
          throw err;
        }
        if (!deleted) return JSON.stringify({ error: 'Configuration policy not found or access denied' });
        return JSON.stringify({ success: true, message: `Policy "${deleted.name}" deleted` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
    validateBeforeFiling: validateConfigPolicyBeforeFiling,
  });

  // 8. configuration_policy_compliance — Tier 1 (read)
  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'configuration policy compliance: organization summary, per-policy device status',
    definition: {
      name: 'configuration_policy_compliance',
      description: 'Check compliance status for configuration policies. Use "summary" for org-wide compliance overview across all config policies, or "status" for per-device compliance details for a specific config policy.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['summary', 'status'], description: 'summary = org-wide overview, status = per-policy device compliance' },
          policyId: { type: 'string', description: 'Configuration policy UUID (required for status)' },
          limit: { type: 'number', description: 'Max results for status (default 50, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('configuration_policy_compliance', async (input, auth) => {
      const action = input.action as string;

      if (action === 'summary') {
        // Get all config policies the caller can see — org-owned AND the
        // partner-wide (org_id NULL) ones the read rule admits (W03a).
        const conditions: SQL[] = [];
        const oc = policyReadCondition(auth);
        if (oc) conditions.push(oc);

        const policies = await db
          .select({ id: configurationPolicies.id, name: configurationPolicies.name, status: configurationPolicies.status })
          .from(configurationPolicies)
          .where(conditions.length > 0 ? and(...conditions) : undefined);

        if (policies.length === 0) {
          return JSON.stringify({ summary: [], message: 'No configuration policies found' });
        }

        // Get all feature links for these policies
        const policyIds = policies.map((p) => p.id);
        const links = await db
          .select({ id: configPolicyFeatureLinks.id, configPolicyId: configPolicyFeatureLinks.configPolicyId, featureType: configPolicyFeatureLinks.featureType })
          .from(configPolicyFeatureLinks)
          .where(and(
            inArray(configPolicyFeatureLinks.configPolicyId, policyIds),
            notInArray(configPolicyFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
          ));

        // Compliance per policy, inherited rules included, narrowed to the
        // devices this caller may see. Without the exact-device axis a
        // device-bound (or device-LESS analysis) AI run read fleet-wide
        // compliance counts here (#6096); the `status` branch narrows alike.
        const byPolicy = await getConfigPolicyComplianceByPolicy(policyIds, auth.allowedSiteIds, auth.allowedDeviceIds);

        // Aggregate stats per config policy
        const summary = policies.map((policy) => {
          const { total, compliant, nonCompliant, pending, error } =
            byPolicy.get(policy.id) ?? { total: 0, compliant: 0, nonCompliant: 0, pending: 0, error: 0 };

          return {
            policyId: policy.id,
            policyName: policy.name,
            status: policy.status,
            featureCount: links.filter((l) => l.configPolicyId === policy.id).length,
            compliance: { total, compliant, nonCompliant, pending, error },
          };
        });

        return JSON.stringify({ summary, coverage: COMPLIANCE_COVERAGE_NOTE });
      }

      if (action === 'status') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required for status' });
        const policyId = input.policyId as string;

        // Verify access to this policy (a read: the read predicate, W03a)
        const policy = await getConfigPolicy(policyId, auth, { access: 'read' });
        if (!policy) return JSON.stringify({ error: 'Configuration policy not found or access denied' });

        // The policy's links, its parent's included (as the compliance scan reads them)
        const links = await db
          .select({ id: configPolicyEffectiveFeatureLinks.id })
          .from(configPolicyEffectiveFeatureLinks)
          .where(and(
            eq(configPolicyEffectiveFeatureLinks.configPolicyId, policyId),
            notInArray(configPolicyEffectiveFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
          ));

        if (links.length === 0) {
          return JSON.stringify({ policyId, policyName: policy.name, devices: [], message: 'No feature links configured' });
        }

        // Get per-device compliance rows for these feature links
        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 100);
        const rows = await db
          .select({
            configPolicyId: automationPolicyCompliance.configPolicyId,
            configItemName: automationPolicyCompliance.configItemName,
            deviceId: automationPolicyCompliance.deviceId,
            status: automationPolicyCompliance.status,
            details: automationPolicyCompliance.details,
            lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
            remediationAttempts: automationPolicyCompliance.remediationAttempts,
          })
          .from(automationPolicyCompliance)
          .where(
            and(
              currentConfigRuleResult(),
              inArray(automationPolicyCompliance.configPolicyId, links.map((l) => l.id)),
              // The policy's organization says whose results these are: a link
              // can be shared with other policies, and a device can move.
              policy.orgId === null ? undefined : complianceDeviceInOrg(policy.orgId),
              // Exact-device axis (#6096 #11): these rows are device-attributable
              // (status + `details`) and the tool takes no deviceId, so the
              // declarative gate never runs. `undefined` for an unrestricted
              // caller — no narrowing.
              deviceScopeCondition(auth, automationPolicyCompliance.deviceId),
              // Site axis, independent of the device pin: a site-restricted
              // tech reads only its own sites' device rows, as `summary` counts.
              complianceSiteCondition(auth.allowedSiteIds)
            )
          )
          .limit(limit);

        return JSON.stringify({
          policyId,
          policyName: policy.name,
          devices: rows.map((row) => ({ ...row, details: withoutObservedStateValues(row.details) })),
          showing: rows.length,
          coverage: COMPLIANCE_COVERAGE_NOTE,
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // 9. manage_policy_feature_link — Tier 2 (write)
  registerTool({
    tier: 2,
    domain: 'security',
    searchHint: 'configuration policy feature links and bundled settings: add, update, remove, list',
    definition: {
      name: 'manage_policy_feature_link',
      description: 'Policy links: add, update, remove, list; describe for inlineSettings/featurePolicyId. Device purge is irreversible. alert_rule / monitoring: RETIRED. Author conditions with manage_monitor_definitions; attach via featureType "monitors".',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'remove', 'list', 'describe'], description: 'The action to perform' },
          configPolicyId: { type: 'string', description: 'Configuration policy UUID' },
          featureLinkId: { type: 'string', description: 'Feature link UUID (required for update/remove)' },
          featureType: {
            type: 'string',
            enum: [...CONFIG_FEATURE_TYPES],
            description: 'Feature type (required for add/describe)',
          },
          featurePolicyId: { type: 'string', description: 'Standalone policy UUID to link (for linked policy types)' },
          inlineSettings: { type: 'object', description: 'Inline configuration settings (use describe for the feature type shape)' },
        },
        required: ['action'],
        anyOf: [
          { properties: { action: { const: 'describe' } }, required: ['featureType'] },
          { properties: { action: { enum: ['add', 'update', 'remove', 'list'] } }, required: ['configPolicyId'] },
        ],
      },
    },
    handler: safeHandler('manage_policy_feature_link', async (input, auth) => {
      const action = input.action as string;
      if (action === 'describe') {
        const featureType = input.featureType;
        if (typeof featureType !== 'string' || !Object.prototype.hasOwnProperty.call(POLICY_FEATURE_INLINE_SETTINGS_REFERENCE, featureType)) {
          return JSON.stringify({ error: `featureType must be one of: ${CONFIG_FEATURE_TYPES.join(', ')}` });
        }
        const ft = featureType as ConfigFeatureType;
        return JSON.stringify({ featureType: ft, linkOnly: LINK_ONLY_FEATURE_TYPES.has(ft), inlineSettings: POLICY_FEATURE_INLINE_SETTINGS_REFERENCE[ft], example: INLINE_SETTINGS_EXAMPLES[ft], featurePolicyIdHint: FEATURE_POLICY_ID_HINTS[ft] });
      }
      const configPolicyId = input.configPolicyId as string;
      if (!configPolicyId) return JSON.stringify({ error: 'configPolicyId is required' });

      const mfaError = mfaGatedToolError('manage_policy_feature_link', action, auth);
      if (mfaError) return mfaError;

      // Reads (list) are not gated by the site-ceiling — only add/update/remove.
      if (action !== 'list' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'add' && isRetiredConfigFeatureType(input.featureType)) {
        return retiredFeatureRefusal(input.featureType);
      }

      // Verify access to the parent policy
      const policy = await getConfigPolicy(configPolicyId, auth);
      if (!policy) return JSON.stringify({ error: 'Configuration policy not found or access denied' });

      if (action === 'list') {
        const links = projectFeatureLinksForReader(await listFeatureLinks(configPolicyId), policy.orgId, auth);
        return JSON.stringify({ configPolicyId, policyName: policy.name, featureLinks: links });
      }

      // Feature-link writes on a partner-wide policy (org_id NULL) push config
      // to every org under the partner — same capability gate as the HTTP
      // routes. (The add/update/remove services below don't take auth, so this
      // handler is the enforcement point for the AI path.)
      if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
        return JSON.stringify({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
      }

      // RMM-QA-176 D9.3. Belt-and-braces to the input-aware tier escalation in
      // aiGuardrails, and the ANTI-BYPASS for `update`: featureType is not a
      // required input there, so a call that omits it presents nothing the
      // guardrail hook can recognise as maintenance and would auto-execute at
      // tier 2. Resolve the EXISTING link's type unconditionally (one indexed
      // lookup, reused by the update branch below) and make the omission an
      // actionable refusal, not a silent write.
      let existingFeatureType: string | undefined;
      let existingInlineSettings: unknown = null;
      let existingFeaturePolicyId: string | null = null;
      if (action === 'update') {
        const featureLinkIdForLookup = input.featureLinkId as string | undefined;
        if (!featureLinkIdForLookup) return JSON.stringify({ error: 'featureLinkId is required for update' });
        const [existingLink] = await db
          .select({
            featureType: configPolicyFeatureLinks.featureType,
            featurePolicyId: configPolicyFeatureLinks.featurePolicyId,
            inlineSettings: configPolicyFeatureLinks.inlineSettings,
          })
          .from(configPolicyFeatureLinks)
          .where(and(
            eq(configPolicyFeatureLinks.id, featureLinkIdForLookup),
            eq(configPolicyFeatureLinks.configPolicyId, configPolicyId),
          ))
          .limit(1);
        existingFeatureType = existingLink?.featureType as string | undefined;
        existingInlineSettings = existingLink?.inlineSettings ?? null;
        existingFeaturePolicyId = existingLink?.featurePolicyId ?? null;
        if (isRetiredConfigFeatureType(existingFeatureType)) {
          return retiredFeatureRefusal(existingFeatureType);
        }
      }

      const touchesMaintenance =
        (action === 'add' && input.featureType === 'maintenance') ||
        (action === 'update' && existingFeatureType === 'maintenance');

      if (touchesMaintenance) {
        // `?.` deliberately: callers build this context in several shapes and a
        // hard read would turn any principal-less one into a safeHandler-wrapped
        // generic tool error rather than reaching the real handler.
        const principalKind = auth.principal?.kind;
        if (principalKind === 'api_key' || principalKind === 'oauth_grant') {
          // NOT an MFA check. Machine contexts carry token:{} (mcpServer.ts:2246)
          // and hasSatisfiedMfa passes ANY context when ENABLE_2FA is off
          // (middleware/auth.ts:884-887), so an MFA-based denial would admit
          // exactly the callers this refuses. `ai_agent` is deliberately NOT
          // here: an approved agent run must proceed (approval is upstream).
          return JSON.stringify({ error: MAINTENANCE_LINK_MACHINE_PRINCIPAL_DENIED });
        }
        if (action === 'update' && input.featureType !== 'maintenance') {
          return JSON.stringify({ error: MAINTENANCE_LINK_FEATURE_TYPE_REQUIRED });
        }
      }

      // #10100: same anti-bypass as maintenance. The guardrail escalates
      // containment to tier 3 from input.featureType, so an update must name it.
      if (action === 'update' && existingFeatureType === 'containment' && input.featureType !== 'containment') {
        return JSON.stringify({ error: CONTAINMENT_LINK_FEATURE_TYPE_REQUIRED });
      }

      if (action === 'add') {
        const featureType = input.featureType as string | undefined;
        if (!featureType) return JSON.stringify({ error: 'featureType is required for add' });

        // Org-scoped-only features (backup, onedrive_helper) can't be authored
        // on a partner-wide policy — mirror the HTTP route's 400 rejection
        // (featureLinks.ts) here, since addFeatureLink itself doesn't know the
        // policy's owner. Shared source of truth: ORG_SCOPED_ONLY_FEATURE_TYPES.
        if (policy.orgId === null && ORG_SCOPED_ONLY_FEATURE_TYPES.has(featureType as ConfigFeatureType)) {
          return JSON.stringify({
            error: `The "${featureType}" feature is not supported on partner-wide policies; it must be configured on an organization-scoped policy.`,
          });
        }

        // #12594: same Helper branding check as the HTTP route (featureLinks.ts).
        if (featureType === 'helper') {
          const refusal = await helperBrandingToolRefusal(configPolicyId, input.inlineSettings);
          if (refusal) return refusal;
        }

        if (featureType === 'containment' && input.featurePolicyId) {
          return JSON.stringify({ error: 'containment is inline-only; featurePolicyId must not be set' });
        }

        if (featureType === 'wake_on_lan' && input.featurePolicyId) {
          return JSON.stringify({ error: 'wake_on_lan is inline-only; featurePolicyId must not be set' });
        }

        if (featureType === 'security_agents') {
          const refusal = securityAgentsToolRefusal(input.featurePolicyId ?? null, input.inlineSettings ?? null);
          if (refusal) return refusal;
        }

        // PAM settings decide elevation capture on every device the policy
        // reaches: the person behind the session needs pam.manage_policy + MFA.
        if (featureType === 'pam') {
          const refusal = await pamLinkToolRefusal(auth, true);
          if (refusal) return refusal;
        }

        // #11070: compared with the link in effect (the parent's, for a new override).
        if (featureType === 'oem_updates') {
          const refusal = oemUpdatesToolRefusal(
            input.featurePolicyId ?? null,
            oemUpdatesPreviousForWrite(policy),
            input.inlineSettings ?? null,
          );
          if (refusal) return refusal;
        }

        // #13202: compared with the patch link in effect (the parent's, for a new override).
        if (featureType === 'patch' && patchBitLockerTurnsOn(patchBitLockerPreviousForWrite(policy), input.inlineSettings ?? null)) {
          return PATCH_BITLOCKER_AI_REFUSAL;
        }

        // Authorization before validation, as on the HTTP route.
        if (featureType === 'automation') {
          const refusal = await automationExecuteToolRefusal(auth, null, input.inlineSettings ?? null);
          if (refusal) return refusal;
        }

        let inlineSettings: unknown = input.inlineSettings;
        const validated = await validateInlineSettingsForFeature(featureType, inlineSettings, (input.featurePolicyId as string | undefined) ?? null);
        if ('error' in validated) return JSON.stringify(validated);
        inlineSettings = validated.value;

        // #6263 W03: same ruleSetIds gate as the HTTP route (featureLinks.ts).
        if (featureType === 'security') {
          const ruleSets = await checkSecurityRuleSetsWrite({ orgId: policy.orgId, partnerId: policy.partnerId }, inlineSettings);
          if (!ruleSets.ok) return JSON.stringify(ruleSets.body);
        }

        if (featureType === 'software_policy') {
          const refusal = await executableRulesToolRefusal(auth, await linkChangeBringsExecutableRules(
            (input.featurePolicyId as string | undefined) ?? null, softwarePolicyLinkInEffect(policy),
          ));
          if (refusal) return refusal;
          const softwareChangeRefusal = await automaticSoftwareChangeToolRefusal(auth, await newLinkSoftwareChange(
            (input.featurePolicyId as string | undefined) ?? null, softwarePolicyLinkInEffect(policy),
          ));
          if (softwareChangeRefusal) return softwareChangeRefusal;
        }

        // addFeatureLink returns null (instead of throwing) on a duplicate —
        // see the comment on its onConflictDoNothing insert in
        // configurationPolicy.ts for why the raised-violation catch pattern
        // doesn't work inside this tool call's withDbAccessContext transaction.
        let link;
        try {
          link = featureType === 'automation' || featureType === 'compliance'
            ? await addFeatureLink(
                configPolicyId,
                featureType,
                (input.featurePolicyId as string) ?? null,
                inlineSettings ?? null,
                undefined,
                undefined,
                { codeAuthority: await codeAuthorityForToolCaller(auth) },
              )
            : featureType === 'pam'
            ? await addFeatureLink(
                configPolicyId,
                featureType,
                (input.featurePolicyId as string) ?? null,
                inlineSettings ?? null,
                undefined,
                undefined,
                // Checked above (pamLinkToolRefusal); the service judges it again.
                { codeAuthority: await codeAuthorityForToolCaller(auth) },
              )
            : await addFeatureLink(
                configPolicyId,
                featureType as any,
                (input.featurePolicyId as string) ?? null,
                inlineSettings ?? null
              );
        } catch (err) {
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          if (err instanceof AutomationTriggerError) return JSON.stringify({ error: err.message, code: err.code });
          if (err instanceof ScheduleTimeZoneError) return JSON.stringify({ error: `Invalid inline settings — ${err.message}` });
          const refusal = warrantyConsentRefusal(err);
          if (refusal) return refusal;
          throw err;
        }
        if (!link) {
          return JSON.stringify({ error: `Feature type "${featureType}" already exists on this policy. Use update action instead.` });
        }
        return JSON.stringify({
          success: true,
          featureLink: withoutFeatureLinkAuthority(link),
          ...autoQuarantineReapprovalWarning(featureType, inlineSettings ?? null),
        });
      }

      if (action === 'update') {
        const featureLinkId = input.featureLinkId as string | undefined;
        if (!featureLinkId) return JSON.stringify({ error: 'featureLinkId is required for update' });

        // #12594: same Helper branding check as the HTTP route (featureLinks.ts).
        if (existingFeatureType === 'helper' && input.inlineSettings !== undefined) {
          const refusal = await helperBrandingToolRefusal(configPolicyId, input.inlineSettings);
          if (refusal) return refusal;
        }

        if (existingFeatureType === 'containment' && input.featurePolicyId) {
          return JSON.stringify({ error: 'containment is inline-only; featurePolicyId must not be set' });
        }

        if (existingFeatureType === 'wake_on_lan' && input.featurePolicyId) {
          return JSON.stringify({ error: 'wake_on_lan is inline-only; featurePolicyId must not be set' });
        }

        if (existingFeatureType === 'security_agents') {
          const refusal = securityAgentsToolRefusal(input.featurePolicyId, input.inlineSettings);
          if (refusal) return refusal;
        }

        if (existingFeatureType === 'pam') {
          const refusal = await pamLinkToolRefusal(auth, true);
          if (refusal) return refusal;
        }

        if (existingFeatureType === 'oem_updates') {
          const refusal = oemUpdatesToolRefusal(input.featurePolicyId, existingInlineSettings, input.inlineSettings);
          if (refusal) return refusal;
        }

        // #13202: compared with the stored link as the PATCH route reads it
        // (getConfigPolicy's links: normalized row first); the raw mirror read
        // above is a fallback only for a link that listing does not return.
        if (existingFeatureType === 'patch') {
          const stored = (policy.featureLinks as Array<{ id: string; inlineSettings?: unknown }> | undefined)
            ?.find((l) => l.id === featureLinkId);
          const previous = stored ? stored.inlineSettings ?? null : existingInlineSettings;
          if (patchBitLockerTurnsOn(previous, input.inlineSettings)) return PATCH_BITLOCKER_AI_REFUSAL;
        }

        let lockedSoftwarePolicyRefusal: string | null = null;
        if (existingFeatureType === 'software_policy' && input.featurePolicyId !== undefined) {
          const stored = (policy.featureLinks as Array<{ id: string; featurePolicyId?: string | null }> | undefined)
            ?.find((l) => l.id === featureLinkId);
          const refusal = await executableRulesToolRefusal(auth, await linkChangeBringsExecutableRules(
            input.featurePolicyId as string | null, stored?.featurePolicyId ?? null,
          ));
          if (refusal) return refusal;
          const softwareChangeRefusal = await automaticSoftwareChangeToolRefusal(auth, await newLinkSoftwareChange(
            input.featurePolicyId as string | null, stored?.featurePolicyId ?? null,
          ));
          if (softwareChangeRefusal) return softwareChangeRefusal;
          // As in the PATCH route: keeping the reference is exempt only while
          // the row still names it when the write locks it (below).
          if (input.featurePolicyId === (stored?.featurePolicyId ?? null)) {
            lockedSoftwarePolicyRefusal = await executableRulesToolRefusal(auth, await linkBringsExecutableRules(input.featurePolicyId as string | null))
              ?? await automaticSoftwareChangeToolRefusal(auth, await linkSoftwareChange(input.featurePolicyId as string | null));
          }
        }

        // Compared with the stored link as the PATCH route reads it (getConfigPolicy's
        // links: normalized rows, else the JSON mirror). The raw mirror read above
        // is a fallback only for a link that listing does not return.
        if (existingFeatureType === 'automation' && input.inlineSettings !== undefined) {
          const stored = policy.featureLinks?.find((l: { id: string }) => l.id === featureLinkId)?.inlineSettings
            ?? existingInlineSettings;
          const refusal = await automationExecuteToolRefusal(auth, stored, input.inlineSettings);
          if (refusal) return refusal;
        }

        const updates: { featurePolicyId?: string | null; inlineSettings?: unknown } = {};
        if (input.featurePolicyId !== undefined) updates.featurePolicyId = input.featurePolicyId as string | null;
        if (input.inlineSettings !== undefined) {
          let inlineSettings: unknown = input.inlineSettings;
          // update doesn't take featureType, so the existing link's type says
          // which validate-via-schema rule applies (same reasoning as the 'add'
          // branch above). Resolved once, above the maintenance gate — the
          // lookup has to happen for EVERY update, not only inlineSettings
          // ones, or a featurePolicyId-only edit of a maintenance link would
          // slip past that gate entirely.
          const validated = await validateInlineSettingsForFeature(
            existingFeatureType,
            inlineSettings,
            input.featurePolicyId === undefined ? existingFeaturePolicyId : input.featurePolicyId as string | null,
          );
          if ('error' in validated) return JSON.stringify(validated);
          inlineSettings = validated.value;
          if (existingFeatureType === 'security') {
            const ruleSets = await checkSecurityRuleSetsWrite({ orgId: policy.orgId, partnerId: policy.partnerId }, inlineSettings);
            if (!ruleSets.ok) return JSON.stringify(ruleSets.body);
          }
          updates.inlineSettings = inlineSettings;
        }

        let updated;
        // As in the PATCH route: the write hands over the link as it locked it,
        // for the check above and for the audit's old values.
        let lockedPrevious: { featurePolicyId: string | null; inlineSettings: unknown } | undefined;
        const onLockedPrevious = (previous: { featurePolicyId: string | null; inlineSettings: unknown }) => {
          if (lockedSoftwarePolicyRefusal && (previous.featurePolicyId ?? null) !== updates.featurePolicyId) {
            throw new LockedLinkWriteRefusal(JSON.parse(lockedSoftwarePolicyRefusal));
          }
          lockedPrevious = previous;
        };
        try {
          updated = existingFeatureType === 'automation' || existingFeatureType === 'compliance' || existingFeatureType === 'pam'
            // A pam link was checked above (pamLinkToolRefusal); the service judges it again.
            ? await updateFeatureLink(featureLinkId, updates, configPolicyId, undefined, undefined, {
                codeAuthority: await codeAuthorityForToolCaller(auth),
                onLockedPrevious,
              })
            : await updateFeatureLink(featureLinkId, updates, configPolicyId, undefined, undefined, { onLockedPrevious });
        } catch (err) {
          if (err instanceof LockedLinkWriteRefusal) return JSON.stringify(err.body);
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          if (err instanceof AutomationTriggerError) return JSON.stringify({ error: err.message, code: err.code });
          if (err instanceof ScheduleTimeZoneError) return JSON.stringify({ error: `Invalid inline settings — ${err.message}` });
          const refusal = warrantyConsentRefusal(err);
          if (refusal) return refusal;
          throw err;
        }
        if (!updated) return JSON.stringify({ error: 'Feature link not found' });
        // The same old/new-value row the REST route writes (featureLinks.ts).
        auditToolWrite(auth, {
          orgId: policy.orgId,
          partnerId: policy.partnerId ?? null,
          action: 'config_policy.feature_link.update',
          resourceType: 'configuration_policy',
          resourceId: configPolicyId,
          resourceName: policy.name,
          details: featureLinkUpdateAuditDetails(
            featureLinkId,
            {
              featureType: existingFeatureType ?? String(updated.featureType),
              featurePolicyId: lockedPrevious ? lockedPrevious.featurePolicyId : existingFeaturePolicyId,
              inlineSettings: lockedPrevious ? lockedPrevious.inlineSettings : existingInlineSettings,
            },
            updated as Record<string, unknown>,
            updates,
          ),
        });
        return JSON.stringify({
          success: true,
          featureLink: withoutFeatureLinkAuthority(updated),
          ...(updates.inlineSettings !== undefined
            ? autoQuarantineReapprovalWarning(existingFeatureType, updates.inlineSettings)
            : {}),
        });
      }

      if (action === 'remove') {
        const featureLinkId = input.featureLinkId as string | undefined;
        if (!featureLinkId) return JSON.stringify({ error: 'featureLinkId is required for remove' });

        // #11070: removing an override reverts the policy to its parent's vendor
        // updates link; when that arms beyond the override, it is arming.
        const removing = (policy.featureLinks as Array<{ id: string; featureType: string }> | undefined)
          ?.find((l) => l.id === featureLinkId);
        if (removing?.featureType === 'oem_updates' && overrideDeleteArmsOemUpdates(policy)) {
          return OEM_UPDATES_AI_REFUSAL;
        }
        if (removing?.featureType === 'security_agents' && overrideDeleteArmsSecurityAgents(policy)) {
          return SECURITY_AGENTS_AI_REFUSAL;
        }
        // #13202: removing a patch override reverts to the parent's patch link;
        // when that has BitLocker suspension on and the override did not (or the
        // parent cannot be read), it turns it on.
        if (removing?.featureType === 'patch' && overrideDeleteArmsPatchBitLocker(policy)) {
          return PATCH_BITLOCKER_AI_REFUSAL;
        }
        // #13202 review: with no patch link to revert to (no parent, or a
        // parent without one), the policy and every child inheriting this
        // link stop deciding patch, and their devices go to the next policy
        // in line; refused when that could put suspension into effect.
        if (removing?.featureType === 'patch' && await patchLinkDeleteExposesPatchBitLocker(configPolicyId)) {
          return PATCH_BITLOCKER_AI_REFUSAL;
        }
        // Removing PAM settings changes elevation capture on every device the
        // policy reaches (for a child, its parent's link takes over).
        const removingPam = removing?.featureType === 'pam';
        if (removingPam) {
          const refusal = await pamLinkToolRefusal(auth, true);
          if (refusal) return refusal;
        }
        // #5511 W02: removing a warranty override reverts to the parent's link;
        // when that collects (or the parent is unresolvable), it starts HP CMSL
        // installs, the same as the HTTP route's DELETE gate.
        if (removing?.featureType === 'software_policy') {
          const stored = removing as { featurePolicyId?: string | null };
          const refusal = await executableRulesToolRefusal(auth, await linkChangeBringsExecutableRules(
            inheritedSoftwarePolicyLink(policy), stored.featurePolicyId ?? null,
          ));
          if (refusal) return refusal;
          const softwareChangeRefusal = await automaticSoftwareChangeToolRefusal(auth, await newLinkSoftwareChange(
            inheritedSoftwarePolicyLink(policy), stored.featurePolicyId ?? null,
          ));
          if (softwareChangeRefusal) return softwareChangeRefusal;
        }
        if (removing?.featureType === 'warranty' && overrideDeleteStartsHpCmslCollection(policy)) {
          return JSON.stringify({
            error: `Removing this Warranty override restores the parent policy's HP warranty collection, which installs HP software on the devices it reaches. That requires a user with the devices:execute permission — ask them to remove it in the Breeze web app, on the Configuration Policies page.`,
            code: 'HP_CMSL_EXECUTE_REQUIRED',
          });
        }
        // #13622 (Strix, round 2): the same revert for automations.
        if (removing?.featureType === 'automation' && await automationOverrideDeleteActsBeyond(policy)) {
          const refusal = await automationReachToolRefusal(auth);
          if (refusal) return refusal;
        }

        // A child whose own automation or compliance link goes follows its
        // parent's link: code that link runs needs the caller's authority.
        let deleted: Awaited<ReturnType<typeof removeFeatureLink>>;
        try {
          deleted = await removeFeatureLink(featureLinkId, configPolicyId, {
            codeAuthority: await codeAuthorityForToolCaller(auth),
          });
        } catch (err) {
          if (err instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(err.body);
          if (err instanceof PamLinkWriteError) return JSON.stringify(err.body);
          throw err;
        }
        if (!deleted) return JSON.stringify({ error: 'Feature link not found' });
        return JSON.stringify(deleted.kept
          ? { success: true, kept: true, reason: deleted.reason, message: 'Feature items removed; retired history retained' }
          : { success: true, message: 'Feature link removed' });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });
}

/**
 * #12594: the HTTP route's write-time Helper branding check (featureLinks.ts,
 * add and update): invalid values are refused with their details, and branding
 * is refused on a policy that has a site, device group or device assignment.
 * Clearing (null or {}) stays allowed. Settings without a `branding` key skip
 * the assignment lookup, since brandingWriteError would pass them anyway.
 */
async function helperBrandingToolRefusal(configPolicyId: string, inlineSettings: unknown): Promise<string | null> {
  if (typeof inlineSettings !== 'object' || inlineSettings === null || !('branding' in inlineSettings)) return null;
  const levels = (await listAssignments(configPolicyId)).map((a) => a.level);
  const err = brandingWriteError(inlineSettings, levels);
  return err ? JSON.stringify({ error: err.error, details: err.details }) : null;
}

/**
 * This tool cannot capture an execution authority (it has no MFA session and
 * does not check devices:execute), so saving a `security` feature clears the
 * stored auto-quarantine approval (services/securityScanQuarantineAuthority.ts).
 * The edit is still allowed; when the resulting settings have auto-quarantine
 * on, tell the model that quarantine is paused until a person re-approves it.
 */
function autoQuarantineReapprovalWarning(featureType: string | null | undefined, inlineSettings: unknown) {
  if (featureType !== 'security' || !securitySettingsAutoQuarantine(inlineSettings)) return {};
  return {
    warning:
      'Auto-quarantine is on for this security feature, but changes made here cannot approve it. '
      + 'Scans now run detect-only (no files are quarantined) until a user with the devices:execute '
      + 'permission and MFA saves the policy\'s security settings in the web UI. Tell the user.',
  };
}
