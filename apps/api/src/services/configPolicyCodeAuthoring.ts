/**
 * Who may author the part of a configuration policy that runs code on devices.
 *
 * Two feature links can make a device run something:
 *  - an `automation` link whose actions include `run_script`,
 *    `execute_command` (free command text, run as SYSTEM) or `deploy_software`;
 *  - a `compliance` link whose rule sets name a remediation script.
 *
 * Writing either needs the same authority doing it directly needs. A script or
 * a command: `scripts:execute`, and access to every script named (the rule
 * `POST /scripts/:id/execute` applies: not deleted, and a system script, a
 * partner-wide script the writer's session can read, or one in an organization
 * the writer can reach). A software deployment: `devices:execute` and a session
 * that has passed the second factor, as starting a deployment does.
 *
 * The check lives in the shared feature-link write path (`addFeatureLink` /
 * `updateFeatureLink`), so the HTTP routes, the AI and MCP tool, and the
 * policy copy all pass through it. The caller supplies its authority as
 * `FeatureLinkWriteOptions.codeAuthority`; a caller that supplies none is
 * refused, so a writer that never checked (a job, a future tool) cannot store
 * code-running settings. It is judged on the settings being SAVED: removing
 * every code-running action needs nothing, and a link stored before this rule
 * keeps working until someone edits it.
 */
import type { PolicyHandoverRefusalCode } from '@breeze/shared';
import { and, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyComplianceRules,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  devices,
  organizations,
  scripts,
  sites,
} from '../db/schema';
import { hasSatisfiedMfa, type AuthContext } from '../middleware/auth';
import { automationLinkIsCandidate, automationRowInEffect } from './configPolicyAutomationRows';
import { automationSettingsActOnDevices } from './automationDeviceActing';
import { softwarePolicyChangeInForce } from './configPolicyAutomaticSoftwareChange';
import { softwarePolicyExecutableRulesInForce } from './configPolicyExecutableRules';
import { assertPamAuthority } from './configPolicyPamLink';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from './permissions';
import { mayChooseRunAs, newRunAsChoices, RUN_AS_CHOICE_CODE, RUN_AS_CHOICE_MESSAGE } from './scriptRunAsAuthority';

/** The writer's authority, captured from a resolved session by {@link codeAuthorityFor}. */
export type ConfigPolicyCodeAuthority = {
  /** The writer holds `scripts:execute`. */
  scriptsExecute: boolean;
  /** The writer holds `scripts:write`, and may choose the identity a script runs as. Absent reads as not held. */
  scriptsWrite?: boolean;
  /** The writer holds `devices:execute`. Absent reads as not held. */
  devicesExecute?: boolean;
  /** The writer's session satisfies the MFA policy. Absent reads as not satisfied. */
  mfaSatisfied?: boolean;
  /** An AI agent or flow run: its refusal says a signed-in user is needed. */
  automationRun?: boolean;
  /**
   * The writer holds `pam.manage_policy`. Absent reads as not held. Judged with
   * `mfaSatisfied` by configPolicyPamLink.ts for every write that changes which
   * PAM settings a device follows.
   */
  pamManagePolicy?: boolean;
  canAccessOrg: (orgId: string) => boolean;
};

export function codeAuthorityFor(
  auth: Pick<AuthContext, 'canAccessOrg' | 'token'>,
  permissions: UserPermissions | null | undefined,
): ConfigPolicyCodeAuthority {
  return {
    scriptsExecute: !!permissions
      && hasPermission(permissions, PERMISSIONS.SCRIPTS_EXECUTE.resource, PERMISSIONS.SCRIPTS_EXECUTE.action),
    scriptsWrite: mayChooseRunAs(permissions),
    devicesExecute: !!permissions
      && hasPermission(permissions, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
    pamManagePolicy: !!permissions
      && hasPermission(permissions, PERMISSIONS.PAM_MANAGE_POLICY.resource, PERMISSIONS.PAM_MANAGE_POLICY.action),
    mfaSatisfied: hasSatisfiedMfa(auth),
    canAccessOrg: (orgId: string) => auth.canAccessOrg(orgId),
  };
}

/**
 * The authority of the person behind an AI or MCP tool call, resolved from live
 * role rows the way the tools' own permission checks resolve it. An autonomous
 * agent or flow run has no role of its own, so it gets no script authority.
 */
export async function codeAuthorityForToolCaller(auth: AuthContext): Promise<ConfigPolicyCodeAuthority> {
  if (isAutomationPrincipal(auth)) {
    return {
      scriptsExecute: false, devicesExecute: false, pamManagePolicy: false, mfaSatisfied: false,
      automationRun: true, canAccessOrg: () => false,
    };
  }
  return codeAuthorityFor(auth, await permissionsForToolCaller(auth));
}

/** The live permissions of the person behind a call; undefined for an agent or flow run, which has none. */
export async function permissionsForToolCaller(auth: AuthContext): Promise<UserPermissions | undefined> {
  if (isAutomationPrincipal(auth)) return undefined;
  const permissions = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  });
  return permissions ?? undefined;
}

export const SCRIPTS_EXECUTE_REQUIRED_MESSAGE =
  'Running a script or a command from a configuration policy requires the scripts:execute permission.';
export const SCRIPT_NOT_ACCESSIBLE_MESSAGE = 'Unknown or unauthorized script reference';
export const SOFTWARE_DEPLOY_EXECUTE_REQUIRED_MESSAGE =
  'Deploying software from a configuration policy requires the devices:execute permission and MFA.';

export const AUTOMATION_HANDOFF_EXECUTE_REQUIRED_MESSAGE =
  'This change hands devices to another policy whose automations run scripts or commands or deploy software, '
  + 'which requires the devices:execute permission and MFA.';

export const UNINSTALL_HANDOFF_EXECUTE_REQUIRED_MESSAGE =
  'This change hands devices to another policy whose software policy uninstalls software automatically, '
  + 'which requires the devices:execute permission and MFA.';

export const INSTALL_HANDOFF_EXECUTE_REQUIRED_MESSAGE =
  'This change hands devices to another policy whose software policy installs software automatically, '
  + 'which requires the devices:execute permission and MFA.';

export const SIGNED_IN_USER_REQUIRED_MESSAGE =
  'This action needs a signed-in user. An AI agent or flow run cannot do it.';

const REFUSALS = {
  SCRIPTS_EXECUTE_REQUIRED: { status: 403, error: SCRIPTS_EXECUTE_REQUIRED_MESSAGE },
  SCRIPT_NOT_ACCESSIBLE: { status: 400, error: SCRIPT_NOT_ACCESSIBLE_MESSAGE },
  SOFTWARE_DEPLOY_EXECUTE_REQUIRED: { status: 403, error: SOFTWARE_DEPLOY_EXECUTE_REQUIRED_MESSAGE },
  MFA_REQUIRED: { status: 403, error: 'MFA required' },
  AUTOMATION_EXECUTE_REQUIRED: { status: 403, error: AUTOMATION_HANDOFF_EXECUTE_REQUIRED_MESSAGE },
  ARM_REMOVE_EXECUTE_DENIED: { status: 403, error: UNINSTALL_HANDOFF_EXECUTE_REQUIRED_MESSAGE },
  DEVICES_EXECUTE_REQUIRED: { status: 403, error: INSTALL_HANDOFF_EXECUTE_REQUIRED_MESSAGE },
  [RUN_AS_CHOICE_CODE]: { status: 403, error: RUN_AS_CHOICE_MESSAGE },
} as const satisfies Record<
  Exclude<PolicyHandoverRefusalCode, 'PAM_MANAGE_POLICY_REQUIRED'> | 'MFA_REQUIRED' | typeof RUN_AS_CHOICE_CODE,
  { status: 400 | 403; error: string }
>;

export type ConfigPolicyCodeAuthoringCode = keyof typeof REFUSALS;

/** Refusal raised by the shared write path; routes and tools map it from `status` and `body`. */
export class ConfigPolicyCodeAuthoringError extends Error {
  readonly status: 400 | 403;
  readonly body: { error: string; code: string };

  constructor(readonly code: ConfigPolicyCodeAuthoringCode, message?: string) {
    const { status } = REFUSALS[code];
    const error = message ?? REFUSALS[code].error;
    super(error);
    this.name = 'ConfigPolicyCodeAuthoringError';
    this.status = status;
    this.body = { error, code };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function itemsOf(settings: unknown): unknown[] {
  return isRecord(settings) && Array.isArray(settings.items) ? settings.items : [];
}

function scriptIdOf(action: Record<string, unknown>): string | null {
  const id = action.scriptId ?? action.script_id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export type CodeRunningReferences = {
  /** Runs a script or a command. */
  runsCode: boolean;
  /** Installs software from the catalog. */
  deploysSoftware: boolean;
  scriptIds: string[];
};

/**
 * What the settings of a feature link would run: a script or a command (and
 * which saved scripts), a software deployment. Raw or normalized settings both
 * read correctly.
 */
export function codeRunningReferences(featureType: string, settings: unknown): CodeRunningReferences {
  const scriptIds = new Set<string>();
  let runsCode = false;
  let deploysSoftware = false;

  if (featureType === 'automation') {
    for (const item of itemsOf(settings)) {
      const actions = isRecord(item) && Array.isArray(item.actions) ? item.actions : [];
      for (const action of actions) {
        if (!isRecord(action)) continue;
        if (action.type === 'execute_command') runsCode = true;
        if (action.type === 'deploy_software') deploysSoftware = true;
        if (action.type === 'run_script') {
          runsCode = true;
          const id = scriptIdOf(action);
          if (id) scriptIds.add(id);
        }
      }
    }
  } else if (featureType === 'compliance') {
    for (const item of itemsOf(settings)) {
      if (!isRecord(item)) continue;
      if (typeof item.remediationScriptId === 'string' && item.remediationScriptId.length > 0) {
        runsCode = true;
        scriptIds.add(item.remediationScriptId);
      }
      const rules = Array.isArray(item.rules) ? item.rules : [];
      for (const rule of rules) {
        const remediation = isRecord(rule) && isRecord(rule.remediation) ? rule.remediation : null;
        if (remediation?.type !== 'script') continue;
        runsCode = true;
        const id = scriptIdOf(remediation);
        if (id) scriptIds.add(id);
      }
    }
  }

  return { runsCode, deploysSoftware, scriptIds: [...scriptIds] };
}

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Throws {@link ConfigPolicyCodeAuthoringError} when the settings run code the
 * writer may not author. Reads scripts through `executor` (the write's own
 * transaction), under the caller's database context.
 */
export async function assertConfigPolicyCodeAuthoringAllowed(
  executor: DbExecutor,
  featureType: string,
  settings: unknown,
  authority: ConfigPolicyCodeAuthority | null | undefined,
  storedActions?: () => Promise<unknown[]>,
): Promise<void> {
  await assertCodeReferencesAllowed(executor, codeRunningReferences(featureType, settings), authority);
  if (featureType !== 'automation') return;
  await assertRunAsChoicesAllowed(actionsOf(settings), authority, storedActions);
}

/** Every action of an automation link's settings. */
function actionsOf(settings: unknown): unknown[] {
  return itemsOf(settings).flatMap((item) => (isRecord(item) && Array.isArray(item.actions) ? item.actions : []));
}

/**
 * An identity named in a `run_script` action needs `scripts:write`, unless the
 * action is already stored (`newRunAsChoices` in scriptRunAsAuthority.ts).
 * The stored actions are read only when they decide.
 */
async function assertRunAsChoicesAllowed(
  actions: readonly unknown[],
  authority: ConfigPolicyCodeAuthority | null | undefined,
  storedActions?: () => Promise<unknown[]>,
): Promise<void> {
  if (authority?.scriptsWrite || !newRunAsChoices(actions)) return;
  if (storedActions && !newRunAsChoices(actions, await storedActions())) return;
  throw new ConfigPolicyCodeAuthoringError(
    RUN_AS_CHOICE_CODE,
    authority?.automationRun ? SIGNED_IN_USER_REQUIRED_MESSAGE : undefined,
  );
}

/**
 * Saving settings that deploy software needs `devices:execute` and a session
 * that satisfies MFA, as starting a deployment does. Shared with the legacy
 * automation routes (routes/automations.ts), whose installs run under the
 * automation's creator.
 */
export function assertSoftwareDeployAuthority(
  authority: ConfigPolicyCodeAuthority | null | undefined,
  message?: string,
): void {
  if (!authority?.devicesExecute) throw new ConfigPolicyCodeAuthoringError('SOFTWARE_DEPLOY_EXECUTE_REQUIRED', message);
  if (!authority.mfaSatisfied) throw new ConfigPolicyCodeAuthoringError('MFA_REQUIRED');
}

export const AUTOMATION_SOFTWARE_DEPLOY_REQUIRED_MESSAGE =
  'Deploying software from an automation requires the devices:execute permission and MFA.';

/**
 * A legacy automation (`automations` table) runs its `deploy_software` action
 * as the automation's creator. Saving one whose kept actions install software,
 * or turning one on, therefore needs the caller's own `devices:execute` and
 * MFA, the rule above. Turning one off (or deleting it) stops installs and
 * starts none, so it needs nothing more. Every door that writes an automation's
 * actions or turns it on or off calls this: the REST create and update routes,
 * the AI/MCP `manage_automations` enable and disable, and the revert of a
 * Job's switch to a flow (flows/conversion/revert.ts).
 */
export async function assertAutomationSoftwareDeployAuthority(
  resolveAuthority: () => ConfigPolicyCodeAuthority | null | undefined | Promise<ConfigPolicyCodeAuthority | null | undefined>,
  change: { actions: unknown; turnsOffOnly: boolean },
): Promise<void> {
  if (change.turnsOffOnly) return;
  if (!codeRunningReferences('automation', { items: [{ actions: change.actions }] }).deploysSoftware) return;
  // Resolved only when it decides: most automations install nothing.
  const authority = await resolveAuthority();
  assertSoftwareDeployAuthority(
    authority,
    authority?.automationRun ? SIGNED_IN_USER_REQUIRED_MESSAGE : AUTOMATION_SOFTWARE_DEPLOY_REQUIRED_MESSAGE,
  );
}

export const AUTOMATION_SCRIPTS_EXECUTE_REQUIRED_MESSAGE =
  'Running a script or a command from an automation requires the scripts:execute permission.';

/**
 * A legacy automation (`automations` table) runs its `run_script` and
 * `execute_command` actions as the automation's creator, and an edit keeps the
 * creator. Saving one whose kept actions run a script or a command, or turning
 * one on, therefore needs the caller's own `scripts:execute` and access to
 * every script named, the rule configuration-policy automation links follow.
 * Turning one off (or deleting it) starts nothing, so it needs nothing more.
 * Called beside {@link assertAutomationSoftwareDeployAuthority} by the REST
 * create and update routes (including their row-locked re-check), the
 * AI/MCP `manage_automations` enable and disable, and the revert of a Job's
 * switch to a flow. Named scripts are read
 * through `executor`, under the caller's database context. `storedActions` are
 * the automation's own before the save: an identity chosen there is kept, not
 * chosen again (see {@link assertRunAsChoicesAllowed}).
 */
export async function assertAutomationScriptAuthority(
  executor: DbExecutor,
  resolveAuthority: () => ConfigPolicyCodeAuthority | null | undefined | Promise<ConfigPolicyCodeAuthority | null | undefined>,
  change: { actions: unknown; turnsOffOnly: boolean; storedActions?: unknown },
): Promise<void> {
  if (change.turnsOffOnly) return;
  const refs = codeRunningReferences('automation', { items: [{ actions: change.actions }] });
  if (!refs.runsCode) return;
  // Resolved only when it decides: most automations run no script.
  const authority = await resolveAuthority();
  await assertCodeReferencesAllowed(
    executor,
    { ...refs, deploysSoftware: false },
    authority,
    authority?.automationRun ? SIGNED_IN_USER_REQUIRED_MESSAGE : AUTOMATION_SCRIPTS_EXECUTE_REQUIRED_MESSAGE,
  );
  const { actions, storedActions } = change;
  await assertRunAsChoicesAllowed(
    Array.isArray(actions) ? actions : [],
    authority,
    async () => (Array.isArray(storedActions) ? storedActions : []),
  );
}

async function assertCodeReferencesAllowed(
  executor: DbExecutor,
  { runsCode, deploysSoftware, scriptIds }: CodeRunningReferences,
  authority: ConfigPolicyCodeAuthority | null | undefined,
  scriptsExecuteMessage?: string,
): Promise<void> {
  // Message only: the code and status stay those of the permission missing.
  const message = authority?.automationRun ? SIGNED_IN_USER_REQUIRED_MESSAGE : undefined;
  if (deploysSoftware) assertSoftwareDeployAuthority(authority, message);
  if (!runsCode) return;
  if (!authority?.scriptsExecute) {
    throw new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED', scriptsExecuteMessage ?? message);
  }
  if (scriptIds.length === 0) return;

  const rows = await executor
    .select({ id: scripts.id, orgId: scripts.orgId, isSystem: scripts.isSystem })
    .from(scripts)
    .where(and(inArray(scripts.id, scriptIds), isNull(scripts.deletedAt)))
    .limit(scriptIds.length);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of scriptIds) {
    const script = byId.get(id);
    // Missing and unreachable read the same, so the answer names nothing.
    if (!script) throw new ConfigPolicyCodeAuthoringError('SCRIPT_NOT_ACCESSIBLE');
    if (script.isSystem) continue;
    // A partner-wide script (org_id NULL) is readable only within its own
    // partner (RLS), exactly as on the direct execute route.
    if (script.orgId && !authority.canAccessOrg(script.orgId)) {
      throw new ConfigPolicyCodeAuthoringError('SCRIPT_NOT_ACCESSIBLE');
    }
  }
}

// ============================================
// Putting a policy into effect
// ============================================

/** The feature types whose stored rows can run code on a device. */
const CODE_FEATURE_TYPES = ['automation', 'compliance'] as const;
type CodeFeatureType = (typeof CODE_FEATURE_TYPES)[number];

function isCodeFeatureType(featureType: string): featureType is CodeFeatureType {
  return (CODE_FEATURE_TYPES as readonly string[]).includes(featureType);
}

/**
 * What the stored rows of these links would run, read from the normalized
 * tables the runtime reads (`config_policy_automations`,
 * `config_policy_compliance_rules`), not from the links' JSON mirror. Automation
 * rows count while they are in effect ({@link automationRowInEffect}).
 */
async function codeInLinks(
  executor: DbExecutor,
  links: ReadonlyArray<{ id: string; featureType: string }>,
): Promise<CodeRunningReferences> {
  return (await storedCodeInLinks(executor, links)).refs;
}

/**
 * {@link codeInLinks}, and whether an enabled automation among the rows acts on
 * devices (runs a script or a command, or deploys software), the reading the
 * direct assignment gate makes (automationDeviceActing.ts).
 */
async function storedCodeInLinks(
  executor: DbExecutor,
  links: ReadonlyArray<{ id: string; featureType: string }>,
): Promise<{ refs: CodeRunningReferences; actsOnDevices: boolean }> {
  const automationLinkIds = links.filter((l) => l.featureType === 'automation').map((l) => l.id);
  const complianceLinkIds = links.filter((l) => l.featureType === 'compliance').map((l) => l.id);
  const automations = automationLinkIds.length === 0 ? [] : await executor
    .select({ actions: configPolicyAutomations.actions, enabled: configPolicyAutomations.enabled })
    .from(configPolicyAutomations)
    // Only rows the runtime can still run: a row retired with no live workflow
    // conversion runs nowhere, so it neither needs authority nor blocks.
    .where(and(inArray(configPolicyAutomations.featureLinkId, automationLinkIds), automationRowInEffect()));
  const complianceRules = complianceLinkIds.length === 0 ? [] : await executor
    .select({ remediationScriptId: configPolicyComplianceRules.remediationScriptId, rules: configPolicyComplianceRules.rules })
    .from(configPolicyComplianceRules)
    .where(inArray(configPolicyComplianceRules.featureLinkId, complianceLinkIds));

  const fromAutomations = codeRunningReferences('automation', { items: automations });
  const fromCompliance = codeRunningReferences('compliance', { items: complianceRules });
  return {
    refs: {
      runsCode: fromAutomations.runsCode || fromCompliance.runsCode,
      deploysSoftware: fromAutomations.deploysSoftware || fromCompliance.deploysSoftware,
      scriptIds: [...new Set([...fromAutomations.scriptIds, ...fromCompliance.scriptIds])],
    },
    actsOnDevices: automationSettingsActOnDevices({ items: automations }),
  };
}

/**
 * What a policy would run on the devices it applies to: its own automation and
 * compliance links, and those it inherits from its parent for the types it does
 * not set itself (the effective view the runtime resolves through).
 */
export async function policyCodeInEffect(executor: DbExecutor, configPolicyId: string): Promise<CodeRunningReferences> {
  const links = await executor
    .select({ id: configPolicyEffectiveFeatureLinks.id, featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
      inArray(configPolicyEffectiveFeatureLinks.featureType, [...CODE_FEATURE_TYPES]),
    ));
  return codeInLinks(executor, links);
}

/**
 * Putting a policy into effect where it did not apply before (assigning it,
 * raising an assignment's precedence or widening its filters, activating it)
 * needs the authority authoring the code it carries needs: see
 * {@link assertConfigPolicyCodeAuthoringAllowed}. A policy that runs no code
 * needs nothing, so callers that pass no authority (jobs, policies created
 * empty by a flow) keep working for those.
 */
export async function assertConfigPolicyCodeInEffectAllowed(
  executor: DbExecutor,
  configPolicyId: string,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): Promise<void> {
  await assertCodeReferencesAllowed(executor, await policyCodeInEffect(executor, configPolicyId), authority);
}

/**
 * Removing a child policy's own `featureType` link hands that type back to its
 * parent: the parent's link starts applying on the child's devices. Needs the
 * authority to author what the parent's link runs. Nothing to check for a
 * policy with no parent or a type that runs no code.
 */
export async function assertInheritedCodeAllowed(
  executor: DbExecutor,
  configPolicyId: string,
  featureType: string,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): Promise<void> {
  if (!isCodeFeatureType(featureType)) return;
  const [policy] = await executor
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy?.parentPolicyId) return;
  // A parent cannot have a parent of its own, so its effective links are its
  // own links: exactly what the child inherits.
  const parentLinks = await executor
    .select({ id: configPolicyEffectiveFeatureLinks.id, featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, policy.parentPolicyId),
      eq(configPolicyEffectiveFeatureLinks.featureType, featureType),
    ));
  await assertCodeReferencesAllowed(executor, await codeInLinks(executor, parentLinks), authority);
}

/** True when the references would run anything: a script, a command or a deployment. */
export function runsAnyCode(refs: CodeRunningReferences): boolean {
  return refs.runsCode || refs.deploysSoftware;
}

// ============================================
// Handing devices to another policy
// ============================================

/**
 * The feature types direct assignment gates (assignmentGates.ts
 * `checkAddArming`) whose next policy in line a handoff can put into effect:
 * code (automation, compliance), a software policy's executable rules and PAM
 * settings (pam.manage_policy), and automations that act on devices and a
 * software policy that uninstalls by itself (devices:execute).
 */
const HANDOFF_FEATURE_TYPES = ['automation', 'compliance', 'software_policy', 'pam'] as const;
type HandoffFeatureType = (typeof HANDOFF_FEATURE_TYPES)[number];

function isHandoffFeatureType(featureType: string): featureType is HandoffFeatureType {
  return (HANDOFF_FEATURE_TYPES as readonly string[]).includes(featureType);
}

/**
 * devices:execute with MFA, what direct assignment of a device-acting
 * automation, or of a software policy that uninstalls or installs by itself, needs.
 */
function assertDeviceActingHandoffAuthority(
  authority: ConfigPolicyCodeAuthority | null | undefined,
  code: 'AUTOMATION_EXECUTE_REQUIRED' | 'ARM_REMOVE_EXECUTE_DENIED' | 'DEVICES_EXECUTE_REQUIRED' = 'AUTOMATION_EXECUTE_REQUIRED',
): void {
  const message = authority?.automationRun ? SIGNED_IN_USER_REQUIRED_MESSAGE : undefined;
  if (!authority?.devicesExecute) throw new ConfigPolicyCodeAuthoringError(code, message);
  if (!authority.mfaSatisfied) throw new ConfigPolicyCodeAuthoringError('MFA_REQUIRED');
}

type AssignmentLevel = 'partner' | 'organization' | 'site' | 'device_group' | 'device';
type AssignmentScope = { level: AssignmentLevel; targetId: string };
/**
 * An assignment that stops applying. Its `priority` and its role and OS
 * filters (null: every device), when given, let the check pass over the
 * assignments that cannot take over from it (see successorsPassedOver);
 * without them every successor is judged.
 */
export type HandoffScope = AssignmentScope & {
  priority?: number | null;
  roleFilter?: readonly string[] | null;
  osFilter?: readonly string[] | null;
};
type TargetIds = Record<AssignmentLevel, Set<string>>;
type PolicyOwner = { orgId: string | null; partnerId: string | null };

/**
 * What a write that stops a policy applying somewhere takes away from it.
 * `scopes`: the assignments that stop applying, or `'all'` for every
 * assignment of the policy and of the children that inherit its links (a
 * deactivation, a delete, a link removal). `featureType`: only that type
 * stops applying (a link removal); absent means every type the policy carries.
 * `sameTargetOnly`: only the order among the assignments at the same rank
 * changes (lowering an assignment's precedence): the very same target, and
 * for a device group the member devices' other groups.
 */
export type CodeHandoffChange = {
  scopes: ReadonlyArray<HandoffScope> | 'all';
  featureType?: string;
  sameTargetOnly?: boolean;
  /**
   * The policy keeps its own link of `featureType` (emptied, with retired
   * history). The effective-links view shows a parent's link only to a child
   * with no link of that type, so the parent does not take the type over.
   */
  ownLinkKept?: boolean;
};

/**
 * The (level, target) pairs whose assignments can apply on a device that
 * `scope` reaches, at the same rank or below it: those are the assignments
 * that can take a feature over there when `scope` stops applying. A narrower
 * assignment already outranks `scope`, so it is not among them. Priorities
 * and role and OS filters are judged afterwards, row by row
 * (successorsPassedOver). Read in the caller's context; what it cannot see
 * adds nothing.
 *
 * `sameTargetOnly` (a precedence change) keeps the broader levels out: only
 * the order at `scope`'s own rank changes. For a device group that rank spans
 * every group of each member device, which the resolver orders by priority
 * across groups, so the peer groups stay in.
 */
async function takeoverTargets(executor: DbExecutor, scope: AssignmentScope, sameTargetOnly: boolean): Promise<TargetIds> {
  const ids: TargetIds = {
    partner: new Set(), organization: new Set(), site: new Set(), device_group: new Set(), device: new Set(),
  };
  ids[scope.level].add(scope.targetId);
  if (scope.level === 'device_group') {
    // A member device's other groups rank the same as this one, so a policy
    // assigned to one of them can take over on that device.
    const peers = await executor
      .select({ groupId: deviceGroupMemberships.groupId })
      .from(deviceGroupMemberships)
      .where(inArray(
        deviceGroupMemberships.deviceId,
        executor
          .select({ deviceId: deviceGroupMemberships.deviceId })
          .from(deviceGroupMemberships)
          .where(eq(deviceGroupMemberships.groupId, scope.targetId)),
      ));
    for (const peer of peers) ids.device_group.add(peer.groupId);
  }
  if (!sameTargetOnly) {
    if (scope.level === 'device') {
      const [device] = await executor
        .select({ orgId: devices.orgId, siteId: devices.siteId })
        .from(devices)
        .where(eq(devices.id, scope.targetId))
        .limit(1);
      if (device) { ids.organization.add(device.orgId); ids.site.add(device.siteId); }
      const memberships = await executor
        .select({ groupId: deviceGroupMemberships.groupId })
        .from(deviceGroupMemberships)
        .where(eq(deviceGroupMemberships.deviceId, scope.targetId));
      for (const m of memberships) ids.device_group.add(m.groupId);
    } else if (scope.level === 'device_group') {
      const members = await executor
        .select({ orgId: deviceGroupMemberships.orgId, siteId: devices.siteId })
        .from(deviceGroupMemberships)
        .innerJoin(devices, eq(devices.id, deviceGroupMemberships.deviceId))
        .where(eq(deviceGroupMemberships.groupId, scope.targetId));
      for (const m of members) { ids.organization.add(m.orgId); ids.site.add(m.siteId); }
    } else if (scope.level === 'site') {
      const [site] = await executor
        .select({ orgId: sites.orgId })
        .from(sites)
        .where(eq(sites.id, scope.targetId))
        .limit(1);
      if (site) ids.organization.add(site.orgId);
    }
    if (ids.organization.size > 0) {
      const orgs = await executor
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(inArray(organizations.id, [...ids.organization]));
      for (const org of orgs) if (org.partnerId) ids.partner.add(org.partnerId);
    }
  }
  return ids;
}

function targetPairs(ids: TargetIds): SQL[] {
  return (Object.keys(ids) as AssignmentLevel[])
    .filter((level) => ids[level].size > 0)
    .map((level) => and(eq(configPolicyAssignments.level, level), inArray(configPolicyAssignments.targetId, [...ids[level]]))!);
}

/**
 * The other active policies with an assignment that can take a feature over on
 * a device `scope` reaches once that assignment of `configPolicyId` stops
 * applying: every assignment at the targets {@link takeoverTargets} names. A
 * superset of the policy next in line: the priority and role/OS filter
 * refinements of {@link successorsPassedOver} are not applied, so a caller
 * that refuses when any of them carries something errs on the strict side.
 * Read in the caller's context; what it cannot see adds nothing.
 */
export async function handoffCandidatePolicyIds(
  executor: DbExecutor,
  configPolicyId: string,
  scope: { level: string; targetId: string },
): Promise<string[]> {
  const targets = await takeoverTargets(executor, { level: scope.level as AssignmentLevel, targetId: scope.targetId }, false);
  const rows = await executor
    .select({ configPolicyId: configPolicyAssignments.configPolicyId })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
    ))
    .where(and(ne(configPolicyAssignments.configPolicyId, configPolicyId), or(...targetPairs(targets))));
  return [...new Set(rows.map((row) => row.configPolicyId))].filter((id) => id !== configPolicyId);
}

type SuccessorRow = {
  configPolicyId: string;
  level: string;
  targetId: string;
  priority?: number | null;
  roleFilter?: readonly string[] | null;
  osFilter?: readonly string[] | null;
  orgId?: string | null;
  partnerId?: string | null;
};
type SuccessorLink = { configPolicyId?: string; featureType: string; candidate?: unknown };
type RemovedScope = HandoffScope & { owner?: PolicyOwner };

/** True when a policy owned by `b` applies on every device a policy owned by `a` does (policyOwnershipCondition). */
function appliesWherever(a: PolicyOwner | undefined, b: Pick<SuccessorRow, 'orgId' | 'partnerId'>): boolean {
  if (!a || b.orgId === undefined) return false;
  if (a.orgId !== null) return b.orgId === a.orgId;
  return b.orgId === null && a.partnerId !== null && b.partnerId === a.partnerId;
}

/**
 * True when no device can pass both filters: both are set (a device passes a
 * filter when its value is listed) and share no value. A filter that is not
 * set lets every device through, so it is never disjoint.
 */
function filtersDisjoint(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  return Array.isArray(a) && Array.isArray(b) && !a.some((value) => b.includes(value));
}

function isPriority(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * For each type, the successor policies that cannot take it over from any
 * removed scope that reaches them. A successor row is passed over for a scope
 * when:
 *  - it sits at the scope's own target with a lower priority number: it
 *    already wins there, so nothing changes hands to it;
 *  - its OS or its role filter shares no value with the scope's filter on
 *    the same dimension: it applies on none of the devices the scope did;
 *  - for automation and compliance, the scope's own assignment was not in
 *    effect for the type at all: an assignment at the same target outranks it
 *    with no role or OS filter, of an active policy that is not itself losing
 *    the type, applies wherever the removed one's policy does, and carries
 *    the type in a link the resolver would pick.
 * Anything not known for certain (no priority, an unknown owner, a row no
 * scope's targets name) keeps the successor judged.
 */
function successorsPassedOver(
  scopes: ReadonlyArray<RemovedScope>,
  scopeTargets: ReadonlyArray<TargetIds>,
  rows: ReadonlyArray<SuccessorRow>,
  links: ReadonlyArray<SuccessorLink>,
  losingPolicyIds: ReadonlySet<string>,
  types: ReadonlyArray<HandoffFeatureType>,
): Map<HandoffFeatureType, Set<string>> {
  const carries = (policyId: string, type: HandoffFeatureType) => links.some((l) => l.configPolicyId === policyId
    && l.featureType === type
    && (type !== 'automation' || l.candidate === true));
  const outranks = (row: SuccessorRow, scope: RemovedScope) => row.level === scope.level
    && row.targetId === scope.targetId
    && isPriority(row.priority) && isPriority(scope.priority)
    && row.priority < scope.priority;
  const notInEffect = (scope: RemovedScope, type: HandoffFeatureType) => (type === 'automation' || type === 'compliance')
    && rows.some((row) => outranks(row, scope)
      && row.roleFilter === null && row.osFilter === null
      && !losingPolicyIds.has(row.configPolicyId)
      && appliesWherever(scope.owner, row)
      && carries(row.configPolicyId, type));
  const passesOver = (scope: RemovedScope, row: SuccessorRow, type: HandoffFeatureType) =>
    outranks(row, scope)
    || filtersDisjoint(scope.osFilter, row.osFilter)
    || filtersDisjoint(scope.roleFilter, row.roleFilter)
    || notInEffect(scope, type);

  const kept = new Map(types.map((type) => [type, new Set<string>()]));
  for (const row of rows) {
    const reaching = scopes.filter((_scope, i) => scopeTargets[i]![row.level as AssignmentLevel]?.has(row.targetId));
    for (const type of types) {
      if (reaching.length === 0 || reaching.some((scope) => !passesOver(scope, row, type))) kept.get(type)!.add(row.configPolicyId);
    }
  }
  const passedOver = new Map<HandoffFeatureType, Set<string>>();
  for (const type of types) {
    passedOver.set(type, new Set(rows.map((row) => row.configPolicyId).filter((id) => !kept.get(type)!.has(id))));
  }
  return passedOver;
}

/**
 * A write that stops a policy applying somewhere (removing or narrowing an
 * assignment, lowering its precedence, deactivating or deleting the policy,
 * removing one of its links) hands those devices to the next policy in line
 * for each feature type it carried. The write puts what that policy carries
 * into effect there, so it needs what direct assignment of it needs:
 *  - code (automation, compliance): the authority authoring that code needs
 *    ({@link assertConfigPolicyCodeAuthoringAllowed});
 *  - an enabled automation that acts on devices: devices:execute with MFA;
 *  - a software_policy link whose executable rules are in force, or a `pam`
 *    link: pam.manage_policy with MFA (configPolicyPamLink.ts).
 *
 * Judged on every other active policy assigned where it can take over (see
 * takeoverTargets) for the types the policy carried. A policy that carries
 * none of those types hands nothing over; nor does one that is not active,
 * unless an active child inherits its links (then the child's assignments
 * are judged). A link removal whose parent carries the same type, in a link
 * the resolver would pick, hands it to the parent instead
 * ({@link assertInheritedCodeAllowed}).
 */
export async function assertCodeHandoffAllowed(
  executor: DbExecutor,
  configPolicyId: string,
  change: CodeHandoffChange,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): Promise<void> {
  let onlyType: HandoffFeatureType | undefined;
  if (change.featureType !== undefined) {
    if (!isHandoffFeatureType(change.featureType)) return;
    onlyType = change.featureType;
  }
  if (change.scopes !== 'all' && change.scopes.length === 0) return;

  const [policy] = await executor
    .select({
      status: configurationPolicies.status,
      parentPolicyId: configurationPolicies.parentPolicyId,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
    })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return;
  // An inactive policy applies nowhere itself, so a named assignment of its own
  // hands nothing over. Its active children still inherit its links (the
  // effective-links view does not look at the parent's status), so a write on
  // the whole policy is judged at theirs.
  const sourceActive = policy.status === 'active';
  if (!sourceActive && change.scopes !== 'all') return;

  const carried = await executor
    .select({ featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
      inArray(configPolicyEffectiveFeatureLinks.featureType, onlyType ? [onlyType] : [...HANDOFF_FEATURE_TYPES]),
    ));
  const types = [...new Set(carried.map((l) => l.featureType as string))].filter(isHandoffFeatureType);
  if (types.length === 0) return;

  // The parent's link takes the type over only when the resolver would pick
  // it: an automation link whose rows are all retired is passed over, and the
  // next policy in line takes the devices instead. A policy that keeps its own
  // link of the type hides the parent's link, so nothing passes to the parent.
  if (onlyType && policy.parentPolicyId && change.ownLinkKept !== true) {
    const [parentLink] = await executor
      .select({ id: configPolicyEffectiveFeatureLinks.id })
      .from(configPolicyEffectiveFeatureLinks)
      .where(and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, policy.parentPolicyId),
        eq(configPolicyEffectiveFeatureLinks.featureType, onlyType),
        ...(onlyType === 'automation' ? [automationLinkIsCandidate(configPolicyEffectiveFeatureLinks.id)] : []),
      ))
      .limit(1);
    if (parentLink) return;
  }

  const ownerOf = (row: { orgId?: string | null; partnerId?: string | null }): PolicyOwner | undefined =>
    row.orgId === undefined || row.partnerId === undefined ? undefined : { orgId: row.orgId, partnerId: row.partnerId };
  let scopes: ReadonlyArray<RemovedScope>;
  let losingPolicyIds: Set<string>;
  if (change.scopes === 'all') {
    const heirs = await executor
      .select({
        configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId,
        orgId: configurationPolicies.orgId,
        partnerId: configurationPolicies.partnerId,
      })
      .from(configPolicyEffectiveFeatureLinks)
      .innerJoin(configurationPolicies, and(
        eq(configurationPolicies.id, configPolicyEffectiveFeatureLinks.configPolicyId),
        eq(configurationPolicies.status, 'active'),
      ))
      .where(and(
        eq(configPolicyEffectiveFeatureLinks.sourcePolicyId, configPolicyId),
        eq(configPolicyEffectiveFeatureLinks.inherited, true),
        inArray(configPolicyEffectiveFeatureLinks.featureType, types),
      ));
    const policyIds = [...new Set([...(sourceActive ? [configPolicyId] : []), ...heirs.map((h) => h.configPolicyId)])];
    if (policyIds.length === 0) return;
    losingPolicyIds = new Set(policyIds);
    const owners = new Map<string, PolicyOwner | undefined>([[configPolicyId, ownerOf(policy)]]);
    for (const heir of heirs) owners.set(heir.configPolicyId, ownerOf(heir));
    const assignments = await executor
      .select({
        configPolicyId: configPolicyAssignments.configPolicyId,
        level: configPolicyAssignments.level,
        targetId: configPolicyAssignments.targetId,
        priority: configPolicyAssignments.priority,
        roleFilter: configPolicyAssignments.roleFilter,
        osFilter: configPolicyAssignments.osFilter,
      })
      .from(configPolicyAssignments)
      .where(inArray(configPolicyAssignments.configPolicyId, policyIds));
    scopes = assignments.map((a) => ({ ...a, owner: owners.get(a.configPolicyId) }));
  } else {
    losingPolicyIds = new Set([configPolicyId]);
    scopes = change.scopes.map((scope) => ({ ...scope, owner: ownerOf(policy) }));
  }
  if (scopes.length === 0) return;

  const scopeTargets: TargetIds[] = [];
  for (const scope of scopes) scopeTargets.push(await takeoverTargets(executor, scope, change.sameTargetOnly === true));
  const pairs = scopeTargets.flatMap(targetPairs);
  const successors: SuccessorRow[] = (await executor
    .select({
      configPolicyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
    ))
    .where(and(ne(configPolicyAssignments.configPolicyId, configPolicyId), or(...pairs))))
    .filter((row) => row.configPolicyId !== configPolicyId);
  const successorIds = [...new Set(successors.map((row) => row.configPolicyId))];
  if (successorIds.length === 0) return;

  const successorLinks = await executor
    .select({
      id: configPolicyEffectiveFeatureLinks.id,
      configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId,
      featureType: configPolicyEffectiveFeatureLinks.featureType,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      candidate: sql<boolean>`${automationLinkIsCandidate(configPolicyEffectiveFeatureLinks.id)}`,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .where(and(
      inArray(configPolicyEffectiveFeatureLinks.configPolicyId, successorIds),
      inArray(configPolicyEffectiveFeatureLinks.featureType, types),
    ));
  const passedOver = successorsPassedOver(scopes, scopeTargets, successors, successorLinks, losingPolicyIds, types);
  const judged = successorLinks.filter((link) =>
    !passedOver.get(link.featureType as HandoffFeatureType)?.has(link.configPolicyId));
  await assertHandoffLinksAllowed(executor, judged, authority);
}

/** Judges what the successors' links would put into effect (see {@link assertCodeHandoffAllowed}). */
async function assertHandoffLinksAllowed(
  executor: DbExecutor,
  links: ReadonlyArray<{ id: string; featureType: string; featurePolicyId?: string | null }>,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): Promise<void> {
  const stored = await storedCodeInLinks(executor, links);
  await assertCodeReferencesAllowed(executor, stored.refs, authority);
  if (stored.actsOnDevices) assertDeviceActingHandoffAuthority(authority);

  const softwarePolicyIds = [...new Set(links
    .filter((l) => l.featureType === 'software_policy' && l.featurePolicyId)
    .map((l) => l.featurePolicyId as string))];
  for (const softwarePolicyId of softwarePolicyIds) {
    if (await softwarePolicyExecutableRulesInForce(softwarePolicyId, executor)) {
      assertPamAuthority(authority);
      break;
    }
  }
  for (const softwarePolicyId of softwarePolicyIds) {
    const change = await softwarePolicyChangeInForce(softwarePolicyId, executor);
    if (change) {
      assertDeviceActingHandoffAuthority(authority, change === 'install' ? 'DEVICES_EXECUTE_REQUIRED' : 'ARM_REMOVE_EXECUTE_DENIED');
      break;
    }
  }
  if (links.some((l) => l.featureType === 'pam')) assertPamAuthority(authority);
}
