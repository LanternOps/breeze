/**
 * AI Software Compliance Tools
 *
 * Tools for software compliance policies and automation policy compliance status.
 * - get_software_compliance (Tier 1): Software policy compliance status
 * - manage_software_policy (Tier 3): CRUD for software policies
 * - remediate_software_violation (Tier 3): Queue software remediation
 * - query_compliance_policies (Tier 1): List automation compliance policies
 * - get_compliance_status (Tier 1): Device-level compliance for a policy
 */

import { db, runOnDbTransaction } from '../db';
import {
  devices,
  softwareComplianceStatus,
  softwarePolicies,
  automationPolicies,
  automationPolicyCompliance,
} from '../db/schema';
import { eq, and, desc, sql, inArray, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { bumpApprovalGeneration } from './approvalGeneration';
import { aiCallerExecutableRulesRefusal } from './softwarePolicyExecutableRulesAuthorization';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import { scheduleSoftwareRemediation } from '../jobs/softwareRemediationWorker';
import { MAX_REMEDIATION_DEVICES } from './softwarePolicyRemediationPreview';
import { cleanupSoftwarePolicyElevations, markPolicyOutOfForce, evaluateSoftwarePolicyArming, normalizeSoftwarePolicyRules } from './softwarePolicyService';
import { aiCallerArmRemovalRefusal, protectedAutoRemoveRefusal, willBeArmedForInstall } from './softwarePolicyAuthorization';
import { carriedRuleListsRefusal, carriedSoftwareListRefusal, disarmsRemoval, emptyAllowlistRefusal, SOFTWARE_POLICY_CHANGED_CODE, SOFTWARE_POLICY_CHANGED_MESSAGE } from './softwarePolicyRemovalArming';
import { cancelDisarmedPolicyUninstalls } from './softwarePolicyUninstallCancel';
import { lockComplianceRowsOfPolicy } from './softwareComplianceRowLock';
import {
  auditSoftwarePolicyToolEvent,
  auditToolDisarmCancel,
  summarizeEnforcementChange,
  AI_AUTO_INSTALL_REFUSAL_MESSAGE,
  AI_INSTALL_ARMED_POLICY_REFUSAL_MESSAGE,
  isPureDeactivation,
  remediationOptionsArmsAutoInstall,
} from './aiToolsSoftwarePolicyAudit';
import { managedSoftwarePolicyRefusal } from './securityAgents/managedSoftwarePolicyGuard';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { getPolicyWithOrgCheck } from '../routes/policyManagement/helpers';
import { withoutObservedStateValues } from './complianceRuleResults';
import {
  deviceScopeCondition,
  resolveSiteAllowedDeviceIds,
  runFrozenDeviceIds,
  SITE_SCOPE_EMPTY_NOTE,
} from './aiToolsSiteScope';
import type { ToolExecutionContext } from './toolExecutionContext';
import { resolveWritableToolOrgId } from './aiToolWriteOrg';
import { SOFTWARE_RULE_LISTS, type SoftwarePolicyRuleMode } from '@breeze/shared';
import { saveListAnswersNotReady, saveListAnswersNotReadyUnderLock } from './softwareListAnswersReady';
import { givenRuleLists, readRuleList, ruleListChanges, ruleListSaveRefusal, rulesToStore } from './softwarePolicyRuleLists';
import type { SoftwarePolicyRulesDefinition } from '../db/schema/softwarePolicies';

/** The rule lists a call of manage_software_policy names, without its other fields. */
function softwareListsOf(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(SOFTWARE_RULE_LISTS.map((list) => [list, input[list]]));
}

/** A policy may hold only `approved`, or only `denied`. */
function hasSoftwareRule(rules: SoftwarePolicyRulesDefinition): boolean {
  return SOFTWARE_RULE_LISTS.some((list) => (rules[list]?.length ?? 0) > 0);
}

type AiToolTier = 1 | 2 | 3 | 4;

/**
 * #6911: `manage_software_policy:create` is user-owned on release
 * (`USER_OWNED_RELEASE_ACTIONS` in `jobs/intentReleaseWorker.ts`) — it writes
 * `auth.user.id` into `software_policies.created_by`, a `users` FK. Under the
 * rebuilt agent auth that id is an `aiAgents.id`, so refuse rather than write
 * a row whose owner the worker and this handler's auth disagree about.
 * Mirrors `aiToolsFleet.ts`'s `approverReleaseMismatch`.
 */
function approverReleaseMismatch(auth: AuthContext, context: ToolExecutionContext | undefined): boolean {
  return !!context?.approverRelease && context.approverRelease.approverUserId !== auth.user.id;
}



/**
 * manage_software_policy (also served via MCP, same tool registry and
 * handler) writes softwarePolicies directly without going through
 * routes/softwarePolicies.ts, so it re-runs the route's PAM-authority decision
 * through the shared `aiCallerExecutableRulesRefusal`, against the principal
 * BEHIND the AI/MCP session — Tier 3 "requires approval" is a generic AI
 * guardrail, not a pam.manage_policy check.
 */

export function registerComplianceTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

// ============================================
// get_software_compliance - Tier 1 (auto-execute)
// ============================================

registerTool({
  tier: 1,
  domain: 'patching',
  searchHint: 'software compliance, unauthorized installations, missing required software and policy violations',
  deviceArgs: ['deviceIds'],
  definition: {
    name: 'get_software_compliance',
    description: 'Check software compliance status across the fleet. Shows policy violations, unauthorized installations, and missing required software.',
    input_schema: {
      type: 'object' as const,
      properties: {
        policyId: { type: 'string', description: 'Filter by specific policy ID' },
        deviceIds: { type: 'array', items: { type: 'string' }, description: 'Filter by device IDs' },
        status: { type: 'string', enum: ['compliant', 'violation', 'unknown'], description: 'Filter by compliance status' },
        limit: { type: 'number', description: 'Max results (default 50, max 500)' },
      },
    },
  },
  handler: async (input, auth) => {
    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(devices.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (typeof input.policyId === 'string') conditions.push(eq(softwareComplianceStatus.policyId, input.policyId));
    if (typeof input.status === 'string') conditions.push(eq(softwareComplianceStatus.status, input.status));
    if (Array.isArray(input.deviceIds) && input.deviceIds.length > 0) {
      conditions.push(inArray(softwareComplianceStatus.deviceId, input.deviceIds as string[]));
    }

    // Site axis (app-layer only; RLS does NOT enforce it). softwareComplianceStatus
    // has no site_id column, so narrow by the in-scope device-id set. A restricted
    // caller with zero in-scope devices short-circuits to empty results. This
    // intersects with the optional caller-supplied deviceIds filter above
    // (most-restrictive wins).
    if (auth.allowedSiteIds && auth.canAccessSite) {
      const queryOrgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
      if (!queryOrgId) {
        return JSON.stringify({ count: 0, compliance: [] });
      }
      const allowed = await resolveSiteAllowedDeviceIds(queryOrgId, auth);
      if (!allowed || allowed.length === 0) {
        return JSON.stringify({ count: 0, compliance: [], scopeNote: SITE_SCOPE_EMPTY_NOTE });
      }
      conditions.push(inArray(softwareComplianceStatus.deviceId, allowed));
    }

    // Exact-device axis, applied independently of the site axis: a device-LESS
    // analysis run carries `allowedDeviceIds` with NO `allowedSiteIds`, so the
    // branch above no-ops for it and the tool read the whole org (#6086).
    const complianceDeviceCondition = deviceScopeCondition(auth, softwareComplianceStatus.deviceId);
    if (complianceDeviceCondition) conditions.push(complianceDeviceCondition);

    const limit = Math.min(Math.max(1, Number(input.limit) || 50), 500);

    const rows = await db
      .select({
        compliance: {
          policyId: softwareComplianceStatus.policyId,
          deviceId: softwareComplianceStatus.deviceId,
          status: softwareComplianceStatus.status,
          violations: softwareComplianceStatus.violations,
          lastChecked: softwareComplianceStatus.lastChecked,
          remediationStatus: softwareComplianceStatus.remediationStatus,
        },
        policy: {
          id: softwarePolicies.id,
          name: softwarePolicies.name,
          mode: softwarePolicies.mode,
        },
        device: {
          id: devices.id,
          hostname: devices.hostname,
        },
      })
      .from(softwareComplianceStatus)
      .innerJoin(softwarePolicies, eq(softwareComplianceStatus.policyId, softwarePolicies.id))
      .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(softwareComplianceStatus.lastChecked))
      .limit(limit);

    return JSON.stringify({
      count: rows.length,
      compliance: rows.map((row) => ({
        device: row.device.hostname,
        policy: row.policy.name,
        mode: row.policy.mode,
        status: row.compliance.status,
        violations: row.compliance.violations ?? [],
        remediationStatus: row.compliance.remediationStatus ?? 'none',
        lastChecked: row.compliance.lastChecked,
      })),
    });
  },
});

// ============================================
// manage_software_policy - Tier 3 (requires approval)
// ============================================

registerTool({
  tier: 3,
  domain: 'patching',
  searchHint: 'software allowlist, blocklist and audit policies: create, update, disable, list, get',
  definition: {
    name: 'manage_software_policy',
    description: 'Create, update, disable (soft-delete), list, or fetch software policies (allowlist/blocklist/audit). Actions: create, update, delete, list, get.',
    input_schema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'delete', 'list', 'get'], description: 'Action to perform' },
        policyId: { type: 'string', description: 'Policy ID (for update/delete/get)' },
        orgId: { type: 'string', description: 'Organization ID (required for create in partner/system scope)' },
        name: { type: 'string', description: 'Policy name' },
        description: { type: 'string', description: 'Policy description' },
        mode: { type: 'string', enum: ['allowlist', 'blocklist', 'audit'], description: 'Policy mode. An update to or from allowlist needs software in the same call; any change of mode needs approved or denied too if the policy has them.' },
        software: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              vendor: { type: 'string' },
              minVersion: { type: 'string' },
              maxVersion: { type: 'string' },
              catalogId: { type: 'string' },
              reason: { type: 'string' },
              literalName: { type: 'boolean', description: 'Match the name exactly as written: * is a character, not a wildcard' },
              permittedOnly: { type: 'boolean', description: 'Allowlist only: the title is permitted where installed but not required (never missing, never installed)' },
              autoRemove: { type: 'boolean', description: 'Blocklist only: keep removing this title while enforcement is on, even with autoUninstall off. Needs devices.execute and MFA.' },
            },
          },
          description: 'Software rule definitions',
        },
        approved: { type: 'array', items: { type: 'object' }, description: 'Blocklist only: approved titles, rules as in software. Left out keeps them; send the list without a rule to take it out. New entries are refused.' },
        denied: { type: 'array', items: { type: 'object' }, description: 'Allowlist only: denied titles, rules as in software. Same handling as approved.' },
        allowUnknown: { type: 'boolean', description: 'Allow unmatched software in allowlist mode' },
        targetType: { type: 'string', enum: ['organization', 'site', 'device_group', 'devices'], description: 'Target scope' },
        targetIds: { type: 'array', items: { type: 'string' }, description: 'Target IDs' },
        priority: { type: 'number', description: 'Policy priority (0-100)' },
        enforceMode: { type: 'boolean', description: 'Auto-remediate violations' },
        isActive: { type: 'boolean', description: 'Enable/disable policy' },
        remediationOptions: { type: 'object', description: "Options: autoUninstall, notifyUser, gracePeriod, cooldownMinutes. autoInstall is forbidden here; arming installs needs a human with MFA." },
        limit: { type: 'number', description: 'Max results (default 50, max 200)' },
      },
      required: ['action'],
    },
  },
  handler: async (input, auth, context) => {
    const action = input.action as string;
    // Reads (list/get) are not gated by the site-ceiling — only create/update/delete.
    if (action !== 'list' && action !== 'get' && !canMutateOrgWideGovernance(auth)) {
      return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    }

    if (action === 'list') {
      const conditions: SQL[] = [];
      // Dual-axis (#2126): org-owned rows the caller can reach OR partner-wide
      // rows (org_id NULL) owned by the caller's own partner.
      const orgCondition = auth.orgCondition(softwarePolicies.orgId);
      if (orgCondition) {
        conditions.push(
          auth.scope === 'partner' && auth.partnerId
            ? sql`(${orgCondition} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`
            : orgCondition
        );
      }
      if (typeof input.mode === 'string') conditions.push(eq(softwarePolicies.mode, input.mode as 'allowlist' | 'blocklist' | 'audit'));
      if (typeof input.isActive === 'boolean') conditions.push(eq(softwarePolicies.isActive, input.isActive));

      const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
      const rows = await db
        .select()
        .from(softwarePolicies)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(softwarePolicies.priority), desc(softwarePolicies.updatedAt))
        .limit(limit);

      return JSON.stringify({ policies: rows, showing: rows.length });
    }

    if (action === 'get') {
      if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
      const conditions: SQL[] = [eq(softwarePolicies.id, input.policyId as string)];
      // Dual-axis (#2126): org-owned rows the caller can reach OR partner-wide
      // rows (org_id NULL) owned by the caller's own partner.
      const orgCondition = auth.orgCondition(softwarePolicies.orgId);
      if (orgCondition) {
        conditions.push(
          auth.scope === 'partner' && auth.partnerId
            ? sql`(${orgCondition} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`
            : orgCondition
        );
      }

      const [policy] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1);
      if (!policy) return JSON.stringify({ error: 'Policy not found or access denied' });

      return JSON.stringify({ policy });
    }

    if (action === 'create') {
      // #6911: user-owned on release — see approverReleaseMismatch.
      if (approverReleaseMismatch(auth, context)) {
        return JSON.stringify({ error: 'approver_auth_mismatch', action });
      }
      if (typeof input.name !== 'string' || typeof input.mode !== 'string') {
        return JSON.stringify({ error: 'name and mode are required for create' });
      }

      const orgResolution = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' ? input.orgId : undefined);
      if (!orgResolution.orgId) return JSON.stringify({ error: orgResolution.error });

      const rules = rulesToStore(null, normalizeSoftwarePolicyRules({
        ...softwareListsOf(input),
        allowUnknown: input.allowUnknown === true,
      }), input.mode as SoftwarePolicyRuleMode) as unknown as SoftwarePolicyRulesDefinition;
      if (!hasSoftwareRule(rules)) {
        return JSON.stringify({ error: 'At least one software rule is required' });
      }

      const createListRefusal = ruleListSaveRefusal(null, rules, input.mode as SoftwarePolicyRuleMode, await saveListAnswersNotReady(rules));
      if (createListRefusal) return JSON.stringify(createListRefusal.body);

      // #8959: never autoRemove the Breeze agent or Breeze Assist, and arming
      // removal (autoRemove on a rule, or autoUninstall for the whole policy)
      // needs devices.execute + MFA from the person, as the route does.
      const createProtectedRefusal = protectedAutoRemoveRefusal(rules);
      if (createProtectedRefusal) return JSON.stringify(createProtectedRefusal);
      const createState = {
        mode: input.mode as string,
        enforceMode: input.enforceMode === true,
        isActive: true,
        rules,
        remediationOptions: input.remediationOptions,
      };
      const createEmptyRefusal = emptyAllowlistRefusal(null, createState);
      if (createEmptyRefusal) return JSON.stringify(createEmptyRefusal);
      const createArmRemovalRefusal = await aiCallerArmRemovalRefusal(auth, null, createState);
      if (createArmRemovalRefusal) return JSON.stringify(createArmRemovalRefusal);

      // Contract-A D4: AI callers may never arm software installation.
      if (remediationOptionsArmsAutoInstall(input.remediationOptions)) {
        return JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE });
      }

      // #5480: the same PAM-authority gate the HTTP route applies to
      // rules.executable[]. This tool's create schema exposes no executable
      // field today, so this is a no-op in practice — kept so create is
      // covered the moment that changes, and to mirror the route exactly.
      const createExecRulesDenied = await aiCallerExecutableRulesRefusal(auth, null, {
        mode: input.mode as string,
        executable: (rules as { executable?: readonly unknown[] }).executable,
      });
      if (createExecRulesDenied) return JSON.stringify({ error: createExecRulesDenied });

      const createNotReady = await saveListAnswersNotReadyUnderLock(null, rules);
      if (createNotReady) return JSON.stringify(createNotReady.body);

      const [policy] = await db
        .insert(softwarePolicies)
        .values({
          orgId: orgResolution.orgId,
          name: input.name as string,
          description: (input.description as string) ?? null,
          mode: input.mode as 'allowlist' | 'blocklist' | 'audit',
          rules,
          enforceMode: input.enforceMode === true,
          remediationOptions: (input.remediationOptions as Record<string, unknown>) ?? null,
          createdBy: auth.user.id,
        })
        .returning();
      if (!policy) {
        return JSON.stringify({ error: 'Failed to create policy' });
      }

      let scheduleWarning: string | undefined;
      try {
        await scheduleSoftwareComplianceCheck(policy.id);
      } catch (error) {
        scheduleWarning = error instanceof Error ? error.message : 'Failed to schedule compliance check';
        console.error(`[aiTools] Failed to schedule compliance check for policy ${policy.id}:`, error);
      }

      auditSoftwarePolicyToolEvent(auth, 'manage_software_policy', {
        orgId: policy.orgId,
        partnerId: policy.partnerId,
        policyId: policy.id,
        policyName: policy.name,
        policyAuditAction: 'policy_created',
        auditLogAction: 'software_policy.create',
        details: {
          mode: policy.mode,
          rules: SOFTWARE_RULE_LISTS.reduce((count, list) => count + (rules[list]?.length ?? 0), 0),
          scheduleWarning,
          ...summarizeEnforcementChange(input),
        },
      });

      return JSON.stringify({ success: true, policyId: policy.id, name: policy.name, ...(scheduleWarning ? { warning: scheduleWarning } : {}) });
    }

    if (action === 'update') {
      if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });

      const conditions: SQL[] = [eq(softwarePolicies.id, input.policyId as string)];
      // Dual-axis (#2126): org-owned rows the caller can reach OR partner-wide
      // rows (org_id NULL) owned by the caller's own partner.
      const orgCondition = auth.orgCondition(softwarePolicies.orgId);
      if (orgCondition) {
        conditions.push(
          auth.scope === 'partner' && auth.partnerId
            ? sql`(${orgCondition} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`
            : orgCondition
        );
      }

      // Before the lock: whether every running server knows `approved` and `denied`.
      const listsNotReady = await saveListAnswersNotReady(input);

      // Locked for the rest of the tool call: the PAM check below and the
      // executable[] carried into the write both judge this exact row, so a
      // concurrent executable-rule change waits instead of being overwritten.
      // As the REST PATCH locks it.
      const [existing] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1).for('no key update');
      if (!existing) return JSON.stringify({ error: 'Policy not found or access denied' });

      // Partner-wide templates are administrable only with the partner-wide
      // capability (same gate as the HTTP route).
      if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
        return JSON.stringify({ error: 'Modifying a partner-wide software policy requires full partner org access (orgAccess must be "all")' });
      }

      // #6960: a generated (security_agents) policy is owned by its config policy.
      const managed = await managedSoftwarePolicyRefusal(existing);
      if (managed) return JSON.stringify(managed);

      // The rules this update writes: each list and allowUnknown that the call
      // leaves out stay as stored, and so do the executable[] rules, which this
      // tool cannot express. Judged below and stored as judged.
      const existingRules = (existing.rules ?? {}) as { executable?: unknown[] };
      const nextMode = (typeof input.mode === 'string' ? input.mode : existing.mode) as SoftwarePolicyRuleMode;
      const listsGiven = SOFTWARE_RULE_LISTS.filter((list) => Array.isArray(input[list]));
      const listGiven = listsGiven.length > 0;
      const nextRules = listGiven || input.allowUnknown !== undefined
        ? rulesToStore(existing, {
          ...givenRuleLists(input, normalizeSoftwarePolicyRules(softwareListsOf(input))),
          allowUnknown: input.allowUnknown,
        }, nextMode) as unknown as SoftwarePolicyRulesDefinition
        : undefined;

      // #7947: judged over the resulting mode and lists, only when this
      // update changes either, so a rename or deactivation is never refused
      // for what is stored. Same rule as routes/softwarePolicies.ts PATCH.
      if (typeof input.mode === 'string' || listGiven) {
        const updateCarriedRefusal = carriedRuleListsRefusal(existing, input.mode, input);
        if (updateCarriedRefusal) return JSON.stringify(updateCarriedRefusal);
        const updateListRefusal = ruleListSaveRefusal(existing, normalizeSoftwarePolicyRules(nextRules ?? existing.rules), nextMode, listsNotReady);
        if (updateListRefusal) return JSON.stringify(updateListRefusal.body);
      }

      // #8959: the same protected-title, empty-allowlist and removal-arming gates as the route
      // PATCH, over the post-write state.
      // The first judges only the lists this call gives, so a stored rule never blocks another change.
      const updateProtectedRefusal = protectedAutoRemoveRefusal(nextRules, listsGiven);
      if (updateProtectedRefusal) return JSON.stringify(updateProtectedRefusal);
      const removalPatch = {
        mode: typeof input.mode === 'string' ? input.mode : undefined,
        enforceMode: typeof input.enforceMode === 'boolean' ? input.enforceMode : undefined,
        isActive: typeof input.isActive === 'boolean' ? input.isActive : undefined,
        rules: nextRules,
        // As the write below: only an object replaces the stored options.
        remediationOptions: input.remediationOptions && typeof input.remediationOptions === 'object'
          ? input.remediationOptions
          : undefined,
      };
      const updateEmptyRefusal = emptyAllowlistRefusal(existing, removalPatch);
      if (updateEmptyRefusal) return JSON.stringify(updateEmptyRefusal);
      const updateArmRemovalRefusal = await aiCallerArmRemovalRefusal(auth, existing, removalPatch);
      if (updateArmRemovalRefusal) return JSON.stringify(updateArmRemovalRefusal);

      // #5480: this tool has no field to set rules.executable[] directly, but
      // it CAN switch `mode` on an existing policy that already carries
      // executable rules set earlier through the HTTP route — the same change
      // `assertMayManageExecutableRules` requires PAM authority for.
      // Evaluated over the post-write merged state, same as the route.
      const updateExecRulesDenied = await aiCallerExecutableRulesRefusal(
        auth,
        { mode: existing.mode, executable: existingRules.executable, isActive: existing.isActive },
        {
          mode: typeof input.mode === 'string' ? input.mode : undefined,
          // Untouched: a software[] replacement below keeps the stored executable[].
          executable: undefined,
          isActive: typeof input.isActive === 'boolean' ? input.isActive : undefined,
        }
      );
      if (updateExecRulesDenied) return JSON.stringify({ error: updateExecRulesDenied });

      // Contract-A D4: AI callers may never arm software installation.
      if (remediationOptionsArmsAutoInstall(input.remediationOptions)) {
        return JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE });
      }

      // QW10: gate the RESULTING (stored + input) state, as REST does. An update
      // that omits remediationOptions would otherwise keep an install-armed
      // policy armed while bumping approvalGeneration (re-approving it under
      // the AI). Disarming is allowed, same as REST.
      const resultingArmed = willBeArmedForInstall(existing, {
        mode: typeof input.mode === 'string' ? input.mode : undefined,
        enforceMode: typeof input.enforceMode === 'boolean' ? input.enforceMode : undefined,
        remediationOptions: input.remediationOptions && typeof input.remediationOptions === 'object'
          ? input.remediationOptions
          : undefined,
      });
      if (resultingArmed && !isPureDeactivation(existing, input)) {
        return JSON.stringify({ error: AI_INSTALL_ARMED_POLICY_REFUSAL_MESSAGE });
      }
      const carriedListRefusal = carriedSoftwareListRefusal(existing, input.mode, input);
      if (carriedListRefusal) return JSON.stringify(carriedListRefusal);

      const updates: Omit<Partial<typeof softwarePolicies.$inferInsert>, 'approvalGeneration'> & { approvalGeneration?: SQL } = {
        updatedAt: new Date(),
        // Site-ceiling gate contract §3: this AI-tool write bypasses
        // routes/softwarePolicies.ts, so it needs its own bump.
        approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
      };
      if (typeof input.name === 'string') updates.name = input.name;
      if (typeof input.description === 'string') updates.description = input.description;
      if (typeof input.mode === 'string') updates.mode = input.mode as 'allowlist' | 'blocklist' | 'audit';
      if (typeof input.enforceMode === 'boolean') updates.enforceMode = input.enforceMode;
      if (typeof input.isActive === 'boolean') updates.isActive = input.isActive;
      if (input.remediationOptions && typeof input.remediationOptions === 'object') {
        updates.remediationOptions = input.remediationOptions as Record<string, unknown>;
      }

      if (nextRules) {
        // The stored executable rules stay, and a policy may hold only those (as the REST PATCH).
        const resulting = normalizeSoftwarePolicyRules(nextRules);
        if (!hasSoftwareRule(resulting) && (resulting.executable?.length ?? 0) === 0) {
          return JSON.stringify({ error: 'At least one software rule is required' });
        }
        updates.rules = nextRules;
      } else if (nextMode !== existing.mode && readRuleList(existing.rules, 'software').length > 0) {
        // As the REST PATCH: `since` starts again on a blocklist and goes under any other mode.
        updates.rules = rulesToStore(existing, {}, nextMode) as unknown as SoftwarePolicyRulesDefinition;
      }

      const notReady = updates.rules === undefined ? null : await saveListAnswersNotReadyUnderLock(existing.rules, updates.rules);
      if (notReady) return JSON.stringify(notReady.body);

      // Same transaction shape as REST PATCH: the write and the PAM elevation
      // cleanup (W04-D15) commit or roll back together.
      // Compare-and-set on the generation of the row the gates above judged
      // (#8959 W4a), as the REST PATCH does.
      let disarmCancel = { names: [] as string[], cancelled: 0 };
      const [updated] = await db.transaction(async (tx) => {
        const rows = await tx
          .update(softwarePolicies)
          .set(updates)
          .where(and(
            eq(softwarePolicies.id, existing.id),
            eq(softwarePolicies.approvalGeneration, existing.approvalGeneration),
          ))
          .returning();
        if (rows.length === 0) return rows;
        if (existing.isActive && input.isActive === false) {
          await cleanupSoftwarePolicyElevations(tx, existing.id);
        }
        // #14736: as the REST PATCH, the titles this save stopped removing
        // lose their queued automatic uninstalls in the same transaction.
        if (disarmsRemoval(existing, rows[0]!)) {
          disarmCancel = await runOnDbTransaction(tx, () => cancelDisarmedPolicyUninstalls({
            policy: existing, before: existing, after: rows[0]!, reason: 'policy_update',
          }));
        }
        // #15435: as the REST PATCH, off or on again, its wait starts anew.
        if (typeof input.isActive === 'boolean' && input.isActive !== existing.isActive) await markPolicyOutOfForce(tx, existing.id);
        return rows;
      });
      if (!updated) {
        return JSON.stringify({ error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE });
      }

      let scheduleWarning: string | undefined;
      try {
        await scheduleSoftwareComplianceCheck(existing.id);
      } catch (error) {
        scheduleWarning = error instanceof Error ? error.message : 'Failed to schedule compliance check';
        console.error(`[aiTools] Failed to schedule compliance check for policy ${existing.id}:`, error);
      }

      // `updates` (not raw `input`) is the set of columns actually written —
      // `input` also carries routing keys like `action`/`policyId` that were
      // never persisted, which would make the trail overstate the change.
      const updatedFields = Object.keys(updates).filter(
        (field) => field !== 'updatedAt' && field !== 'approvalGeneration'
      );
      auditSoftwarePolicyToolEvent(auth, 'manage_software_policy', {
        orgId: existing.orgId,
        partnerId: existing.partnerId,
        policyId: existing.id,
        policyName: updated?.name ?? existing.name,
        policyAuditAction: 'policy_updated',
        auditLogAction: 'software_policy.update',
        details: {
          updatedFields,
          ...(listGiven ? { ruleLists: ruleListChanges(existing.rules, input, nextRules) } : {}),
          scheduleWarning,
          ...summarizeEnforcementChange(input),
        },
      });
      if (disarmCancel.cancelled > 0) auditToolDisarmCancel(auth, 'manage_software_policy', updated, 'policy_update', disarmCancel);

      return JSON.stringify({ success: true, policyId: existing.id, name: updated?.name ?? existing.name, ...(scheduleWarning ? { warning: scheduleWarning } : {}) });
    }

    if (action === 'delete') {
      if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });

      const conditions: SQL[] = [eq(softwarePolicies.id, input.policyId as string)];
      // Dual-axis (#2126): org-owned rows the caller can reach OR partner-wide
      // rows (org_id NULL) owned by the caller's own partner.
      const orgCondition = auth.orgCondition(softwarePolicies.orgId);
      if (orgCondition) {
        conditions.push(
          auth.scope === 'partner' && auth.partnerId
            ? sql`(${orgCondition} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`
            : orgCondition
        );
      }

      // Locked: the uninstalls cancelled below are judged on this row. As the
      // saves, not FOR UPDATE: the cancel waits for status rows (settlePolicyForce).
      const [existing] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1).for('no key update');
      if (!existing) return JSON.stringify({ error: 'Policy not found or access denied' });

      // Same partner-wide administration gate as update.
      if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
        return JSON.stringify({ error: 'Modifying a partner-wide software policy requires full partner org access (orgAccess must be "all")' });
      }

      // #6960: a generated (security_agents) policy is owned by its config policy.
      const managed = await managedSoftwarePolicyRefusal(existing);
      if (managed) return JSON.stringify(managed);

      let disarmCancel = { names: [] as string[], cancelled: 0 };
      await db.transaction(async (tx) => {
        await tx
          .update(softwarePolicies)
          .set({
            isActive: false,
            updatedAt: new Date(),
            // Site-ceiling gate contract §3: a status flip (soft-delete) is
            // exactly the kind of edit an in-flight job needs to detect.
            approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
          })
          .where(eq(softwarePolicies.id, existing.id));

        // W04-D15: revoke elevations this policy minted, as REST DELETE does.
        await cleanupSoftwarePolicyElevations(tx, existing.id);

        // #14736: a deleted list removes nothing, as REST DELETE.
        const deleted = { ...existing, isActive: false };
        if (disarmsRemoval(existing, deleted)) {
          disarmCancel = await runOnDbTransaction(tx, () => cancelDisarmedPolicyUninstalls({
            policy: existing, before: existing, after: deleted, reason: 'policy_delete',
          }));
        }

        await lockComplianceRowsOfPolicy(existing.id, tx);
        await tx
          .delete(softwareComplianceStatus)
          .where(eq(softwareComplianceStatus.policyId, existing.id));
      });

      auditSoftwarePolicyToolEvent(auth, 'manage_software_policy', {
        orgId: existing.orgId,
        partnerId: existing.partnerId,
        policyId: existing.id,
        policyName: existing.name,
        policyAuditAction: 'policy_deleted',
        auditLogAction: 'software_policy.delete',
        details: { name: existing.name },
      });
      if (disarmCancel.cancelled > 0) auditToolDisarmCancel(auth, 'manage_software_policy', existing, 'policy_delete', disarmCancel);

      return JSON.stringify({ success: true, message: `Policy "${existing.name}" disabled` });
    }

    return JSON.stringify({ error: `Unknown action: ${action}` });
  },
});

// ============================================
// remediate_software_violation - Tier 3 (requires approval)
// ============================================

registerTool({
  tier: 3,
  domain: 'patching',
  searchHint: 'software policy violations, queue uninstall remediation for unauthorized software',
  deviceArgs: ['deviceIds'],
  definition: {
    name: 'remediate_software_violation',
    description: 'Queue remediation for software policy violations by scheduling uninstall commands for unauthorized software.',
    input_schema: {
      type: 'object' as const,
      properties: {
        deviceIds: { type: 'array', items: { type: 'string' }, description: 'Devices to remediate' },
        policyId: { type: 'string', description: 'Policy ID' },
        autoUninstall: { type: 'boolean', description: 'Whether to queue uninstall commands (default true)' },
      },
      required: ['policyId'],
    },
  },
  handler: async (input, auth) => {
    const policyId = input.policyId as string;
    const autoUninstall = input.autoUninstall !== false;
    if (!autoUninstall) {
      return JSON.stringify({ error: 'autoUninstall=false is not supported for this remediation action' });
    }

    const conditions: SQL[] = [eq(softwarePolicies.id, policyId)];
    const orgCondition = auth.orgCondition(softwarePolicies.orgId);
    if (orgCondition) conditions.push(orgCondition);

    const [policy] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1);
    if (!policy) return JSON.stringify({ error: 'Policy not found or access denied' });

    // #6960: never remediate a generated (security_agents) policy by hand.
    const managed = await managedSoftwarePolicyRefusal(policy);
    if (managed) return JSON.stringify(managed);

    // Arming gate (#3543, incident #3381). This tool used to refuse only
    // `mode === 'audit'`, so a detect-only policy — enforcement deliberately
    // left off by its owner — could still have fleet-wide uninstalls queued
    // through the model. Tier-3 approval is a prompt-time check on the ACTION,
    // not the policy's own enforcement setting, so it is not a substitute.
    // Deliberately no override parameter: re-arming is an administrator's
    // decision made on the policy, not an argument the model can supply.
    const arming = evaluateSoftwarePolicyArming(policy, 'uninstall');
    if (!arming.armed) {
      auditSoftwarePolicyToolEvent(auth, 'remediate_software_violation', {
        orgId: policy.orgId,
        partnerId: policy.partnerId,
        policyId: policy.id,
        policyName: policy.name,
        policyAuditAction: 'remediation_denied',
        auditLogAction: 'software_policy.remediate',
        result: 'denied',
        details: {
          reason: arming.reason,
          mode: policy.mode,
          enforceMode: policy.enforceMode,
          requestedDeviceCount: Array.isArray(input.deviceIds) ? input.deviceIds.length : 0,
        },
      });
      return JSON.stringify({
        error: `Cannot remediate: ${arming.message}`,
        reason: arming.reason,
        policyId: policy.id,
      });
    }

    let deviceIds = Array.isArray(input.deviceIds)
      ? Array.from(new Set((input.deviceIds as string[]).filter((id) => typeof id === 'string' && id.length > 0)))
      : [];
    let truncated = false;

    // Mirror POST /software-policies/:id/remediate: an explicit list over the
    // cap is refused (the route's zod .max()); the implicit set is truncated.
    if (deviceIds.length > MAX_REMEDIATION_DEVICES) {
      return JSON.stringify({
        error: `Too many devices: remediation is limited to ${MAX_REMEDIATION_DEVICES} devices per request`,
        policyId: policy.id,
        requested: deviceIds.length,
        maxDevices: MAX_REMEDIATION_DEVICES,
      });
    }

    if (deviceIds.length === 0) {
      const complianceConditions: SQL[] = [
        eq(softwareComplianceStatus.policyId, policy.id),
        eq(softwareComplianceStatus.status, 'violation'),
      ];
      const deviceOrgCondition = auth.orgCondition(devices.orgId);
      if (deviceOrgCondition) complianceConditions.push(deviceOrgCondition);

      // Site axis (app-layer only; RLS does NOT enforce it). When the caller
      // supplies no deviceIds, this fallback enumerates ALL violating devices
      // org-wide and queues remediation (a mutation) against them — a
      // site-restricted caller must only reach its in-scope device set.
      // (Caller-supplied deviceIds are already org+site gated centrally via
      // `deviceArgs` → enforceDeviceArgs.)
      if (auth.allowedSiteIds && auth.canAccessSite) {
        const queryOrgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
        if (!queryOrgId) {
          return JSON.stringify({ message: 'No matching violation rows found for remediation', queued: 0 });
        }
        const allowed = await resolveSiteAllowedDeviceIds(queryOrgId, auth);
        if (!allowed || allowed.length === 0) {
          return JSON.stringify({
            message: 'No matching violation rows found for remediation',
            queued: 0,
            scopeNote: SITE_SCOPE_EMPTY_NOTE,
          });
        }
        complianceConditions.push(inArray(softwareComplianceStatus.deviceId, allowed));
      }

      // Exact-device axis, applied independently of the site axis (#6086). This
      // fan-out QUEUES UNINSTALLS, so a device-less analysis run reaching every
      // violating device in the org is the worst shape of this bug.
      const remediationDeviceCondition = deviceScopeCondition(auth, softwareComplianceStatus.deviceId);
      if (remediationDeviceCondition) complianceConditions.push(remediationDeviceCondition);

      // One row per device (a device can carry several violation rows), in a
      // stable order, one past the cap so truncation is detectable: the model
      // must be told when more violating devices remain (W04 review).
      const rows = await db
        .select({ deviceId: softwareComplianceStatus.deviceId })
        .from(softwareComplianceStatus)
        .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
        .where(and(...complianceConditions))
        .groupBy(softwareComplianceStatus.deviceId)
        .orderBy(softwareComplianceStatus.deviceId)
        .limit(MAX_REMEDIATION_DEVICES + 1);

      const distinct = Array.from(new Set(rows.map((row) => row.deviceId)));
      truncated = distinct.length > MAX_REMEDIATION_DEVICES;
      deviceIds = distinct.slice(0, MAX_REMEDIATION_DEVICES);
    }

    if (deviceIds.length === 0) {
      return JSON.stringify({ message: 'No matching violation rows found for remediation', queued: 0 });
    }

    let queued: number;
    try {
      queued = await scheduleSoftwareRemediation(policy.id, deviceIds);
    } catch (error) {
      console.error(`[aiTools] Failed to schedule remediation for policy ${policy.id}:`, error);
      return JSON.stringify({ error: 'Failed to schedule remediation', policyId: policy.id });
    }

    auditSoftwarePolicyToolEvent(auth, 'remediate_software_violation', {
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      policyName: policy.name,
      policyAuditAction: 'remediation_requested',
      auditLogAction: 'software_policy.remediate',
      details: {
        requestedCount: deviceIds.length,
        queued,
      },
    });

    return JSON.stringify({
      message: `Remediation scheduled for ${queued} device(s)`
        + (truncated
          ? `; more violating devices remain beyond the ${MAX_REMEDIATION_DEVICES}-device limit — run it again after this batch completes`
          : ''),
      policyId: policy.id,
      queued,
      deviceIds,
      ...(truncated ? { truncated: true, maxDevices: MAX_REMEDIATION_DEVICES } : {}),
    });
  },
});

// ============================================
// query_compliance_policies - Tier 1 (auto-execute)
// ============================================

registerTool({
  tier: 1,
  domain: 'security',
  searchHint: 'compliance policies and enforcement status',
  definition: {
    name: 'query_compliance_policies',
    description: 'List compliance policies and their enforcement status.',
    input_schema: {
      type: 'object' as const,
      properties: {
        enabled: {
          type: 'boolean',
          description: 'Filter by enabled/disabled status',
        },
        limit: {
          type: 'number',
          description: 'Max results (default 25, max 100)',
        },
      },
    },
  },
  handler: async (input, auth) => {
    const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);

    const conditions: SQL[] = [];
    // Dual-axis (#2129): org-owned rows the caller can reach OR partner-wide
    // rows (org_id NULL) owned by the caller's own partner.
    const orgCond = auth.orgCondition(automationPolicies.orgId);
    if (orgCond) {
      conditions.push(
        auth.scope === 'partner' && auth.partnerId
          ? sql`(${orgCond} OR (${automationPolicies.orgId} IS NULL AND ${automationPolicies.partnerId} = ${auth.partnerId}))`
          : orgCond
      );
    }

    if (input.enabled !== undefined) {
      conditions.push(eq(automationPolicies.enabled, input.enabled as boolean));
    }

    const policies = await db
      .select({
        id: automationPolicies.id,
        name: automationPolicies.name,
        description: automationPolicies.description,
        enabled: automationPolicies.enabled,
        enforcement: automationPolicies.enforcement,
        checkIntervalMinutes: automationPolicies.checkIntervalMinutes,
        lastEvaluatedAt: automationPolicies.lastEvaluatedAt,
        createdAt: automationPolicies.createdAt,
      })
      .from(automationPolicies)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(automationPolicies.createdAt))
      .limit(limit);

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(automationPolicies)
      .where(conditions.length > 0 ? and(...conditions) : undefined);

    return JSON.stringify({
      policies,
      total: Number(countResult[0]?.count ?? 0),
      showing: policies.length,
    });
  },
});

// ============================================
// get_compliance_status - Tier 1 (auto-execute)
// ============================================

registerTool({
  tier: 1,
  domain: 'security',
  searchHint: 'device compliance status for a specific policy',
  deviceArgs: ['deviceId'],
  definition: {
    name: 'get_compliance_status',
    description: 'Get device-level compliance status for a specific policy.',
    input_schema: {
      type: 'object' as const,
      properties: {
        policyId: {
          type: 'string',
          description: 'Policy UUID (required)',
        },
        status: {
          type: 'string',
          enum: ['compliant', 'non_compliant', 'pending', 'error'],
          description: 'Filter by compliance status',
        },
        deviceId: {
          type: 'string',
          description: 'Filter by device UUID',
        },
        limit: {
          type: 'number',
          description: 'Max results (default 50, max 200)',
        },
      },
      required: ['policyId'],
    },
  },
  handler: async (input, auth) => {
    const policyId = input.policyId as string;
    const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);

    // Policy-org check, mirroring the REST route's
    // getPolicyWithOrgCheck (routes/policyManagement/compliance.ts:624): a
    // policyId the caller cannot access must not silently fall through to a
    // device-filtered (but otherwise unchecked) compliance scan.
    const policy = await getPolicyWithOrgCheck(policyId, auth);
    if (!policy) {
      return JSON.stringify({ error: 'Policy not found' });
    }

    const conditions: SQL[] = [
      eq(automationPolicyCompliance.policyId, policyId),
    ];

    // Org scoping via join with devices table
    const orgCond = auth.orgCondition(devices.orgId);
    if (orgCond) conditions.push(orgCond);

    if (input.status) {
      conditions.push(
        eq(
          automationPolicyCompliance.status,
          input.status as typeof automationPolicyCompliance.status.enumValues[number]
        )
      );
    }
    if (input.deviceId) {
      conditions.push(eq(automationPolicyCompliance.deviceId, input.deviceId as string));
    }

    // Site axis (app-layer only; RLS does NOT enforce it). automationPolicyCompliance
    // has no site_id column, so narrow by the in-scope device-id set. A restricted
    // caller with zero in-scope devices short-circuits to empty results. This
    // intersects with the optional deviceId filter above (most-restrictive wins).
    if (auth.allowedSiteIds && auth.canAccessSite) {
      const queryOrgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
      if (!queryOrgId) {
        return JSON.stringify({ records: [], total: 0, showing: 0, breakdown: {} });
      }
      const allowed = await resolveSiteAllowedDeviceIds(queryOrgId, auth);
      if (!allowed || allowed.length === 0) {
        return JSON.stringify({ records: [], total: 0, showing: 0, breakdown: {}, scopeNote: SITE_SCOPE_EMPTY_NOTE });
      }
      conditions.push(inArray(automationPolicyCompliance.deviceId, allowed));
    }

    // Exact-device axis, applied independently of the site axis (#6086).
    const automationDeviceCondition = deviceScopeCondition(auth, automationPolicyCompliance.deviceId);
    if (automationDeviceCondition) conditions.push(automationDeviceCondition);

    const records = await db
      .select({
        policyId: automationPolicyCompliance.policyId,
        deviceId: automationPolicyCompliance.deviceId,
        status: automationPolicyCompliance.status,
        details: automationPolicyCompliance.details,
        lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
        remediationAttempts: automationPolicyCompliance.remediationAttempts,
      })
      .from(automationPolicyCompliance)
      .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
      .where(and(...conditions))
      .orderBy(desc(automationPolicyCompliance.lastCheckedAt))
      .limit(limit);

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(automationPolicyCompliance)
      .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
      .where(and(...conditions));

    // Status breakdown
    const breakdownResult = await db
      .select({
        status: automationPolicyCompliance.status,
        count: sql<number>`count(*)`,
      })
      .from(automationPolicyCompliance)
      .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
      .where(and(...conditions))
      .groupBy(automationPolicyCompliance.status);

    const breakdown: Record<string, number> = {};
    for (const row of breakdownResult) {
      breakdown[row.status] = Number(row.count);
    }

    return JSON.stringify({
      records: records.map((record) => ({ ...record, details: withoutObservedStateValues(record.details) })),
      total: Number(countResult[0]?.count ?? 0),
      showing: records.length,
      breakdown,
    });
  },
});

}
