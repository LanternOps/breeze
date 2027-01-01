/**
 * AI Policy Prerequisite Tools
 *
 * MCP tools for managing standalone policy entities that configuration policies
 * link to via featurePolicyId: update rings, software policies, peripheral policies,
 * and backup configs. These must be created before they can be linked to a config policy.
 */

import { db, hasDbAccessContext, withDbTransaction } from '../db';
import { pgErrorCode, isPgForeignKeyViolationCode } from '../utils/pgErrors';
import { patchPolicies } from '../db/schema/patches';
import { softwarePolicies } from '../db/schema/softwarePolicies';
import { peripheralPolicies } from '../db/schema/peripheralControl';
import { backupConfigs, backupProfiles } from '../db/schema/backup';
import { configPolicyBackupSettings } from '../db/schema/configurationPolicies';
import { eq, and, desc, sql, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { mfaGatedToolError } from './aiToolMfaGate';
import type { AiTool } from './aiTools';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { bumpApprovalGeneration } from './approvalGeneration';
import {
  ringAutoApproveSchema,
  ringAppRulesSchema,
  ringFeatureUpdatesSchema,
  type RingFeatureUpdates,
  mergeRingAutoApproveWrite,
  backupProfileSelectionsSchema,
} from '@breeze/shared/validators';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { schedulePatchComplianceMarks } from './patchCompliance/marks';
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
import { willChangePamGovernedExecutableRules } from './softwarePolicyExecutableRulesDecision';
import { sanitizeThrownToolError } from './aiToolErrors';
import { validateS3Details } from '../routes/backup/schemas';
import {
  isRecord,
  isRedactedSecretMarker,
  preserveSecretFields,
  redactProviderConfig,
  s3EndpointOriginChanged,
} from './backupProviderConfigSecrets';
import { findCiphertextShapedValue } from './backupProviderConfigSealing';
import { localDestinationTargetError } from './localStoreTargets';
import {
  resolvePeripheralPolicyDeviceIds,
} from '../jobs/peripheralJobs';
import { schedulePeripheralPolicyDevicesAfterCommit } from './peripheralPolicyDelivery';
import { resolveWritableToolOrgId } from './aiToolWriteOrg';
import { managedOrgRefusal } from './unassignedPool/protectedOrg';
import { SOFTWARE_RULE_LISTS, type SoftwarePolicyRuleMode, type SoftwareRuleList } from '@breeze/shared';
import { saveListAnswersNotReady, saveListAnswersNotReadyUnderLock, type ListAnswersNotReady } from './softwareListAnswersReady';
import { ruleListChanges, ruleListSaveRefusal, rulesToStore, type StoredRules } from './softwarePolicyRuleLists';
import { carriedRuleListsRefusal, carriedSoftwareListRefusal, disarmsRemoval, emptyAllowlistRefusal, protectedAutoRemoveRefusal, SOFTWARE_POLICY_CHANGED_CODE, SOFTWARE_POLICY_CHANGED_MESSAGE, willBeArmedForRemoval, type SoftwarePolicyRemovalArmingPatch, type SoftwarePolicyRemovalState } from './softwarePolicyRemovalArming';
import type { ToolExecutionContext } from './toolExecutionContext';

/**
 * What a save refuses about its rule lists (#7947, ruleListSaveRefusal), over
 * the resulting mode and rules, as routes/softwarePolicies.ts and
 * manage_software_policy refuse it. `stored` is null on create.
 */
function softwareRuleKeyModeRefusal(
  mode: unknown,
  rules: unknown,
  stored: { mode: string; rules: unknown } | null = null,
  given?: Record<string, unknown>,
  notReady: ListAnswersNotReady | null = null,
): string | null {
  if (mode !== 'allowlist' && mode !== 'blocklist' && mode !== 'audit') return null;
  const carried = stored && carriedRuleListsRefusal(stored, mode, given);
  if (carried) return JSON.stringify(carried);
  const refusal = ruleListSaveRefusal(stored, rules as StoredRules, mode, notReady);
  return refusal ? JSON.stringify(refusal.body) : null;
}

type StoredSoftwareRules = { executable?: unknown[] };

/**
 * The rules a save stores (`stored` is null on create): a list or allowUnknown
 * that the call leaves out keeps its stored value, an empty list clears it.
 * The executable rules, which this tool cannot express, always stay. Same rule
 * as manage_software_policy.
 */
function mergeSoftwareRulesUpdate(
  stored: { mode: string; rules: unknown } | null,
  given: Record<string, unknown>,
  mode: unknown,
): StoredRules {
  return rulesToStore(stored, { ...given, executable: undefined }, mode as SoftwarePolicyRuleMode);
}

/**
 * #8959: the protected-title, empty-allowlist and removal-arming gates of
 * routes/softwarePolicies.ts, for this tool's direct writes. Returns the JSON
 * refusal, or null. The person-behind-the-session lookup is loaded only when
 * the write arms a rule (it pulls the schema barrel).
 */
async function softwareAutoRemoveRefusal(
  auth: AuthContext,
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
  listsGiven: readonly SoftwareRuleList[],
): Promise<string | null> {
  // Only the lists this call gives, so a stored rule never blocks another change.
  const protectedRefusal = protectedAutoRemoveRefusal(patch.rules, listsGiven);
  if (protectedRefusal) return JSON.stringify(protectedRefusal);
  const emptyRefusal = emptyAllowlistRefusal(stored, patch);
  if (emptyRefusal) return JSON.stringify(emptyRefusal);
  if (!willBeArmedForRemoval(stored, patch)) return null;
  const { aiCallerArmRemovalRefusal } = await import('./softwarePolicyAuthorization');
  const refusal = await aiCallerArmRemovalRefusal(auth, stored, patch);
  return refusal ? JSON.stringify(refusal) : null;
}

/**
 * #6911: `manage_update_rings:create`, `manage_software_policies:create` and
 * `manage_peripheral_policies:create` are user-owned on release
 * (`USER_OWNED_RELEASE_ACTIONS` in `jobs/intentReleaseWorker.ts`) — each
 * writes `auth.user.id` into a `created_by` `users` FK
 * (`patch_policies` / `software_policies` / `peripheral_policies`). Under the
 * rebuilt agent auth that id is an `aiAgents.id`, so refuse rather than write
 * a row whose owner the worker and this handler's auth disagree about.
 * Mirrors `aiToolsFleet.ts`'s `approverReleaseMismatch`.
 */
function approverReleaseMismatch(auth: AuthContext, context: ToolExecutionContext | undefined): boolean {
  return !!context?.approverRelease && context.approverRelease.approverUserId !== auth.user.id;
}

/**
 * Defense-in-depth (#1317): the manage_update_rings AI tool writes `autoApprove`
 * straight to the rings JSONB. Without this, the AI could persist the fail-open
 * shape (`enabled: true` with an empty/missing severity set) — harmless today
 * because the read path (patchApprovalEvaluator) fail-closes such rows, but we
 * still reject it at the WRITE boundary so the tool can never store a row that's
 * more permissive than one written through the route's `ringAutoApproveSchema`.
 *
 * Returns the validated/normalized autoApprove object, or an error message
 * string mirroring the route schema's refinement when the input is invalid.
 */
function validateRingAutoApprove(
  raw: unknown,
  storedRaw?: unknown
): { value: Record<string, unknown> } | { error: string } {
  const parsed = ringAutoApproveSchema.safeParse(raw);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid autoApprove configuration.';
    return { error: message };
  }
  // Merge, don't replace: the model routinely writes partial objects for
  // fields it wasn't asked about, so absent third-party fields preserve the
  // ring's current opt-in instead of resetting it to defaults.
  return { value: mergeRingAutoApproveWrite(parsed.data, storedRaw) as unknown as Record<string, unknown> };
}

/**
 * Validate the ring's per-app block/pin rules through the same shared schema
 * the REST route uses (#8184): max 200, unique canonical keys, pin needs a
 * version. Returns the parsed rules or an error string.
 */
function validateRingAppRules(raw: unknown): { value: unknown[] } | { error: string } {
  const parsed = ringAppRulesSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid appRules configuration.' };
  }
  return { value: parsed.data };
}

/**
 * Validate the ring's Windows feature-release policy through the shared schema
 * the REST route uses: block | allow | pin (pin needs a known product and a
 * release like 25H2). Returns the parsed value or an error string.
 */
function validateRingFeatureUpdates(raw: unknown): { value: RingFeatureUpdates } | { error: string } {
  const parsed = ringFeatureUpdatesSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid featureUpdates configuration.' };
  }
  return { value: parsed.data };
}

/**
 * manage_backup_configs used to write `providerConfig` straight to the DB,
 * bypassing the REST routes' S3 endpoint validation entirely (the one
 * remaining save-time hole in Sentry BREEZE-P). Route s3 configs through the
 * same `validateS3Details` helper the REST routes use
 * (routes/backup/schemas.ts) so a malformed/scheme-less endpoint is rejected
 * here instead of shipping to every agent and only failing later at
 * probe/backup time — agent/internal/backup/providers/s3.go does no
 * coercion of its own.
 */
function resolveS3ProviderConfig(
  raw: Record<string, unknown>,
  opts: { storedPrefix?: unknown } = {},
): { value: Record<string, unknown> } | { error: string } {
  const details: Record<string, unknown> = { ...raw };
  const { error, region, endpoint, prefix, keepStoredPrefix } = validateS3Details(details, opts);
  if (error) return { error };
  if (region) details.region = region;
  // #7081: persist the normalized key prefix; none is an absent key. An
  // unchanged stored prefix is left as it is (see validateS3Details).
  if (!keepStoredPrefix) {
    if (prefix) details.prefix = prefix;
    else delete details.prefix;
  }
  if (endpoint) {
    details.endpoint = endpoint;
  } else {
    // coerceS3EndpointUrl returns undefined for a blank/absent endpoint.
    // Without this, a raw '' endpoint would survive in `details` and
    // accumulate as a blank row (Sentry BREEZE-P residual gap (b)).
    delete details.endpoint;
  }
  return { value: details };
}

type AiToolTier = 1 | 2 | 3 | 4;

type Handler = (
  input: Record<string, unknown>,
  auth: AuthContext,
  context?: ToolExecutionContext,
) => Promise<string>;

function orgWhere(auth: AuthContext, orgIdCol: any): SQL | undefined {
  return auth.orgCondition(orgIdCol) ?? undefined;
}

function getPartnerId(auth: AuthContext): string | null {
  return auth.partnerId ?? null;
}

function partnerWhere(auth: AuthContext, partnerIdCol: any): SQL | undefined {
  if (auth.scope === 'system') return undefined; // all partners
  if (auth.partnerId) return eq(partnerIdCol, auth.partnerId);
  // org scope or partnerless: match nothing
  return sql`false`;
}

// Dual-axis access for peripheral_policies (#2131): same shape as
// softwarePolicyWhere — org-owned rows the caller can reach OR partner-wide
// rows (org_id NULL) owned by the caller's own partner.
function peripheralPolicyWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, peripheralPolicies.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${peripheralPolicies.orgId} IS NULL AND ${peripheralPolicies.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// Dual-axis access for software_policies (#2126): org-owned rows the caller can
// reach OR partner-wide rows (org_id NULL) owned by the caller's own partner.
// Mirrors softwarePolicyAccessCondition in routes/softwarePolicies.ts.
function softwarePolicyWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, softwarePolicies.orgId);
  if (!oc) return undefined; // system scope
  // Partner scope only — RLS's breeze_has_partner_access is false for
  // org-scope tokens even when they carry a partnerId.
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// Mirrors profileAccessCondition in routes/backup/profiles.ts.
function backupProfileWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, backupProfiles.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${backupProfiles.orgId} IS NULL AND ${backupProfiles.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

function safeHandler(toolName: string, fn: Handler): Handler {
  return async (input, auth, context) => {
    try {
      // In a savepoint, or the error JSON below is lost to the commit (#11203).
      return await (hasDbAccessContext() ? withDbTransaction(() => fn(input, auth, context)) : fn(input, auth, context));
    } catch (err: unknown) {
      const code = pgErrorCode(err);
      // Log BEFORE the pg-code early returns — those branches return without
      // reaching sanitizeThrownToolError, so without this they log nothing.
      console.error(`[policy-prereq:${toolName}]`, input.action, code ?? '', err);
      if (isPgForeignKeyViolationCode(code)) return JSON.stringify({ error: 'Referenced record not found.' });
      if (code === '23505') return JSON.stringify({ error: 'Duplicate entry — a record with this name already exists.' });
      if (code === '22P02') return JSON.stringify({ error: 'Invalid ID format — expected a valid UUID.' });
      // Fail closed: anything else may embed the query/column list (#2603).
      return JSON.stringify({
        error: sanitizeThrownToolError(`policy-prereq:${toolName}`, err, { action: input.action }),
      });
    }
  };
}

// ============================================
// Register all policy prerequisite tools
// ============================================

export function registerPolicyPrereqTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. manage_update_rings — Update Rings (Patch Policies)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'patching',
    searchHint: 'update rings, patch deferral, deadlines and auto-approval: list, get, create, update',
    definition: {
      name: 'manage_update_rings',
      description: "Manage update rings for patch deferral, deadlines and auto-approval. Use manage_policy_feature_link for policy patch schedules. Actions: list, get, create, update.",
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update'], description: 'Action to perform. Use list/get to query, create/update to modify.' },
          ringId: { type: 'string', description: 'Update ring UUID (required for get/update)' },
          name: { type: 'string', description: 'Ring name (required for create)' },
          description: { type: 'string', description: 'Ring description' },
          deferralDays: { type: 'number', description: 'Days to defer patches before auto-approval (default: 0)' },
          deadlineDays: { type: 'number', description: 'Days after approval before forced install (optional)' },
          gracePeriodHours: { type: 'number', description: 'Hours after deadline before reboot is forced (default: 4)' },
          categories: { type: 'array', items: { type: 'string' }, description: 'Patch categories to include (e.g. ["critical","important","security"])' },
          excludeCategories: { type: 'array', items: { type: 'string' }, description: 'Patch categories to exclude' },
          appRules: { type: 'array', items: { type: 'object' }, description: '[{source:"third_party"|"custom"|"linux",packageId,action:"block"|"pin",pinnedVersion (pin),displayName?}]. Linux: apt/dnf name. 200 unique max; update replaces.' },
          featureUpdates: { type: 'object', description: '{mode:"block"|"allow"|"pin", product:"windows-11"|"windows-10", targetVersion:"25H2"} (pin needs both). Default block. Pin sets WUfB target release.' },
          autoApprove: { type: 'object', description: "enabled, severities, deferralDays, thirdPartyApps, thirdPartyDeferralDays. Enabled needs severities or thirdPartyApps; omitted third-party fields persist." },
          holdFailingVersions: { type: 'boolean', description: 'Hold an app version that fails on devices (default true)' },
          restorePreviousOnMissing: { type: 'boolean', description: 'Reinstall the previous version if an update removes the app (default true)' },
          enabled: { type: 'boolean', description: 'Whether ring is active (for update)' },
          limit: { type: 'number', description: 'Max results for list (default 25, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_update_rings', async (input, auth, context) => {
      const action = input.action as string;

      if (auth.scope === 'organization') {
        return JSON.stringify({ error: 'Update rings are managed at partner scope. Switch to a partner/admin context.' });
      }

      const partnerId = getPartnerId(auth);

      if (action === 'list') {
        const conditions: SQL[] = [];
        const pc = partnerWhere(auth, patchPolicies.partnerId);
        if (pc) conditions.push(pc);
        conditions.push(eq(patchPolicies.enabled, true));
        conditions.push(eq(patchPolicies.kind, 'ring'));

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: patchPolicies.id,
          name: patchPolicies.name,
          description: patchPolicies.description,
          deferralDays: patchPolicies.deferralDays,
          deadlineDays: patchPolicies.deadlineDays,
          gracePeriodHours: patchPolicies.gracePeriodHours,
          categories: patchPolicies.categories,
          autoApprove: patchPolicies.autoApprove,
          ringOrder: patchPolicies.ringOrder,
          createdAt: patchPolicies.createdAt,
        }).from(patchPolicies)
          .where(and(...conditions))
          .orderBy(patchPolicies.ringOrder)
          .limit(limit);

        return JSON.stringify({
          rings: rows,
          showing: rows.length,
          hint: 'Use a ring id with manage_policy_feature_link featureType "patch" and featurePolicyId to link to a configuration policy.',
        });
      }

      if (action === 'get') {
        if (!input.ringId) return JSON.stringify({ error: 'ringId is required' });
        const conditions: SQL[] = [eq(patchPolicies.id, input.ringId as string), eq(patchPolicies.kind, 'ring')];
        const pc = partnerWhere(auth, patchPolicies.partnerId);
        if (pc) conditions.push(pc);

        const [ring] = await db.select().from(patchPolicies).where(and(...conditions)).limit(1);
        if (!ring) return JSON.stringify({ error: 'Update ring not found or access denied' });
        return JSON.stringify({ ring });
      }

      if (action === 'create') {
        // #6911: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!partnerId) return JSON.stringify({ error: 'Partner context required' });
        // Rings are partner-owned by construction — they govern patching for
        // every org under the partner (security review 2026-08-16 §1.1 #3).
        if (!canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Update rings are partner-wide and require full partner org access (orgAccess must be "all")' });
        }
        if (!input.name) return JSON.stringify({ error: 'name is required' });

        // Fail-closed autoApprove (#1317): reject enabled-without-severity at the
        // write boundary, mirroring the route's ringAutoApproveSchema. Omitted →
        // auto-approve nothing ({}).
        let autoApprove: Record<string, unknown> = {};
        if (input.autoApprove != null) {
          const validated = validateRingAutoApprove(input.autoApprove);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          autoApprove = validated.value;
        }

        let appRules: unknown[] = [];
        if (input.appRules != null) {
          const validated = validateRingAppRules(input.appRules);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          appRules = validated.value;
        }

        let featureUpdates: RingFeatureUpdates = { mode: 'block' };
        if (input.featureUpdates != null) {
          const validated = validateRingFeatureUpdates(input.featureUpdates);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          featureUpdates = validated.value;
        }

        const rows = await db.insert(patchPolicies).values({
          partnerId,
          kind: 'ring',
          name: input.name as string,
          description: (input.description as string) ?? null,
          deferralDays: Number(input.deferralDays) || 0,
          deadlineDays: input.deadlineDays != null ? Number(input.deadlineDays) : null,
          gracePeriodHours: Number(input.gracePeriodHours) || 4,
          categories: (input.categories as string[]) ?? [],
          excludeCategories: (input.excludeCategories as string[]) ?? [],
          autoApprove,
          appRules,
          featureUpdates,
          // Outcome switches (#14133); omitted = on (the column default).
          holdFailingVersions: typeof input.holdFailingVersions === 'boolean' ? input.holdFailingVersions : true,
          restorePreviousOnMissing: typeof input.restorePreviousOnMissing === 'boolean' ? input.restorePreviousOnMissing : true,
          createdBy: auth.user.id,
        }).returning();
        const ring = rows[0];
        if (!ring) return JSON.stringify({ error: 'Failed to create update ring' });

        return JSON.stringify({
          success: true,
          ringId: ring.id,
          name: ring.name,
          hint: 'Now link this ring to a configuration policy using manage_policy_feature_link with featureType "patch" and featurePolicyId: "' + ring.id + '"',
        });
      }

      if (action === 'update') {
        if (!input.ringId) return JSON.stringify({ error: 'ringId is required' });
        const conditions: SQL[] = [eq(patchPolicies.id, input.ringId as string), eq(patchPolicies.kind, 'ring')];
        const pc = partnerWhere(auth, patchPolicies.partnerId);
        if (pc) conditions.push(pc);

        const [existing] = await db.select().from(patchPolicies).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Update ring not found or access denied' });
        if (!canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying an update ring requires full partner org access (orgAccess must be "all")' });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.description === 'string') updates.description = input.description;
        if (input.deferralDays != null) updates.deferralDays = Number(input.deferralDays);
        if (input.deadlineDays != null) updates.deadlineDays = Number(input.deadlineDays);
        if (input.gracePeriodHours != null) updates.gracePeriodHours = Number(input.gracePeriodHours);
        if (input.categories) updates.categories = input.categories;
        if (input.excludeCategories) updates.excludeCategories = input.excludeCategories;
        if (input.autoApprove != null) {
          // Fail-closed autoApprove (#1317): reject enabled-without-severity at
          // the write boundary, mirroring the route's ringAutoApproveSchema.
          const validated = validateRingAutoApprove(input.autoApprove, existing.autoApprove);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          updates.autoApprove = validated.value;
        }
        if (input.appRules != null) {
          const validated = validateRingAppRules(input.appRules);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          updates.appRules = validated.value;
        }
        if (input.featureUpdates != null) {
          const validated = validateRingFeatureUpdates(input.featureUpdates);
          if ('error' in validated) return JSON.stringify({ error: validated.error });
          updates.featureUpdates = validated.value;
        }
        if (typeof input.holdFailingVersions === 'boolean') updates.holdFailingVersions = input.holdFailingVersions;
        if (typeof input.restorePreviousOnMissing === 'boolean') updates.restorePreviousOnMissing = input.restorePreviousOnMissing;
        if (typeof input.enabled === 'boolean') updates.enabled = input.enabled;

        await db
          .update(patchPolicies)
          .set(updates)
          .where(and(eq(patchPolicies.id, existing.id), eq(patchPolicies.kind, 'ring')));
        schedulePatchComplianceMarks({ kind: 'ring', ringId: existing.id });
        return JSON.stringify({ success: true, message: `Update ring "${existing.name}" updated` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 2. manage_software_policies — Software Policies
  // ============================================

  registerTool({
    tier: 1,
    domain: 'patching',
    searchHint: 'software allowlist, blocklist and audit policies: list, get, create, update',
    definition: {
      name: 'manage_software_policies',
      description: 'Manage software policies (allowlist/blocklist/audit). Create a software policy first, then link it to a configuration policy\'s software_policy feature via manage_policy_feature_link with featureType "software_policy" and featurePolicyId. Actions: list, get, create, update.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update'], description: 'Action to perform. update: a part of rules left out keeps its stored value; each list given replaces the whole list.' },
          policyId: { type: 'string', description: 'Software policy UUID (required for get/update)' },
          ownerScope: { type: 'string', enum: ['organization', 'partner'], description: "Create ownership: organization (default; needs orgId unless one org accessible) or partner (all-org template; requires full partner org access)." },
          name: { type: 'string', description: 'Policy name (required for create)' },
          description: { type: 'string', description: 'Policy description' },
          mode: { type: 'string', enum: ['allowlist', 'blocklist', 'audit'], description: 'Policy mode (required for create). An update to or from allowlist needs rules.software in the same call; every change needs approved and denied too, if set.' },
          rules: { type: 'object', description: '{ software: [{ name, vendor?, minVersion?, maxVersion?, catalogId?, reason?, permittedOnly?, autoRemove? }], allowUnknown?, approved?, denied? }',
            properties: {
              software: { type: 'array', items: { type: 'object' }, description: 'autoRemove: blocklist only.' },
              approved: { type: 'array', items: { type: 'object' }, description: 'Blocklist only: approved titles, rules as in software. Rules can be taken out; new ones are refused.' },
              denied: { type: 'array', items: { type: 'object' }, description: 'Allowlist only: denied titles, rules as in software. Rules can be taken out; new ones are refused.' },
              allowUnknown: { type: 'boolean' },
            } },
          enforceMode: { type: 'boolean', description: 'Whether to enforce (block/uninstall) or just alert (default: false)' },
          remediationOptions: { type: 'object', description: "Options: autoUninstall, notifyUser, gracePeriod, cooldownMinutes. autoInstall is forbidden here; arming installs needs a human with MFA." },
          isActive: { type: 'boolean', description: 'Active state (for update)' },
          limit: { type: 'number', description: 'Max results for list (default 25, max 100)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new policy (create with ownerScope "organization" only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_software_policies', async (input, auth, context) => {
      const action = input.action as string;
      // Reads (list/get) are not gated by the site-ceiling — only create/update/delete.
      if (action !== 'list' && action !== 'get' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        const access = softwarePolicyWhere(auth);
        if (access) conditions.push(access);
        if (typeof input.mode === 'string') conditions.push(eq(softwarePolicies.mode, input.mode as any));

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: softwarePolicies.id,
          name: softwarePolicies.name,
          description: softwarePolicies.description,
          mode: softwarePolicies.mode,
          isActive: softwarePolicies.isActive,
          enforceMode: softwarePolicies.enforceMode,
          createdAt: softwarePolicies.createdAt,
        }).from(softwarePolicies)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(softwarePolicies.updatedAt))
          .limit(limit);

        return JSON.stringify({
          policies: rows,
          showing: rows.length,
          hint: 'Use a policy id with manage_policy_feature_link featureType "software_policy" and featurePolicyId to link to a configuration policy.',
        });
      }

      if (action === 'get') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
        const conditions: SQL[] = [eq(softwarePolicies.id, input.policyId as string)];
        const access = softwarePolicyWhere(auth);
        if (access) conditions.push(access);

        const [policy] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1);
        if (!policy) return JSON.stringify({ error: 'Software policy not found or access denied' });
        return JSON.stringify({ policy });
      }

      if (action === 'create') {
        // #6911: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        // Ownership axis (#2126): partner-wide templates apply to every org
        // under the partner, so creation is gated on the same capability as
        // the HTTP route. The partner is derived from the caller's own token.
        let owner: { orgId: string | null; partnerId: string | null };
        if (input.ownerScope === 'partner') {
          if (!auth.partnerId) return JSON.stringify({ error: 'Partner-wide software policies require partner scope' });
          if (!canManagePartnerWidePolicies(auth)) {
            return JSON.stringify({ error: 'Partner-wide software policies require full partner org access (orgAccess must be "all")' });
          }
          owner = { orgId: null, partnerId: auth.partnerId };
        } else {
          const resolvedSoftwarePolicyOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
          if (!resolvedSoftwarePolicyOrg.orgId) return JSON.stringify({ error: resolvedSoftwarePolicyOrg.error ?? 'Organization context required' });
          owner = { orgId: resolvedSoftwarePolicyOrg.orgId, partnerId: null };
        }
        if (!input.name) return JSON.stringify({ error: 'name is required' });
        if (!input.mode) return JSON.stringify({ error: 'mode is required (allowlist, blocklist, or audit)' });
        const createRules = mergeSoftwareRulesUpdate(null, (input.rules ?? {}) as Record<string, unknown>, input.mode);
        const createKeyModeRefusal = softwareRuleKeyModeRefusal(input.mode, createRules, null, undefined, await saveListAnswersNotReady(createRules));
        if (createKeyModeRefusal) return createKeyModeRefusal;
        const createAutoRemoveRefusal = await softwareAutoRemoveRefusal(auth, null, {
          mode: input.mode as string,
          enforceMode: input.enforceMode === true,
          isActive: input.isActive !== false,
          rules: input.rules ?? { software: [] },
          remediationOptions: input.remediationOptions,
        }, SOFTWARE_RULE_LISTS);
        if (createAutoRemoveRefusal) return createAutoRemoveRefusal;

        // Contract-A D4: AI callers may never arm software installation.
        if (remediationOptionsArmsAutoInstall(input.remediationOptions)) {
          return JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE });
        }

        const createNotReady = await saveListAnswersNotReadyUnderLock(null, createRules);
        if (createNotReady) return JSON.stringify(createNotReady.body);

        const rows = await db.insert(softwarePolicies).values({
          orgId: owner.orgId,
          partnerId: owner.partnerId,
          name: input.name as string,
          description: (input.description as string) ?? null,
          mode: input.mode as any,
          rules: createRules as any,
          enforceMode: input.enforceMode === true,
          remediationOptions: (input.remediationOptions as any) ?? null,
          isActive: input.isActive !== false,
          createdBy: auth.user.id,
        }).returning();
        const policy = rows[0];
        if (!policy) return JSON.stringify({ error: 'Failed to create software policy' });

        auditSoftwarePolicyToolEvent(auth, 'manage_software_policies', {
          orgId: policy.orgId,
          partnerId: policy.partnerId,
          policyId: policy.id,
          policyName: policy.name,
          policyAuditAction: 'policy_created',
          auditLogAction: 'software_policy.create',
          details: {
            mode: policy.mode,
            ownerScope: owner.partnerId ? 'partner' : 'organization',
            ...summarizeEnforcementChange(input),
          },
        });

        return JSON.stringify({
          success: true,
          policyId: policy.id,
          name: policy.name,
          hint: 'Now link this policy to a configuration policy using manage_policy_feature_link with featureType "software_policy" and featurePolicyId: "' + policy.id + '"',
        });
      }

      if (action === 'update') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
        const conditions: SQL[] = [eq(softwarePolicies.id, input.policyId as string)];
        const access = softwarePolicyWhere(auth);
        if (access) conditions.push(access);

        // Before the lock: whether every running server knows `approved` and `denied`.
        const listsNotReady = await saveListAnswersNotReady(input.rules);

        // Locked for the rest of the tool call's transaction: the checks below
        // and the executable[] carried into the write all judge this exact
        // row, so a concurrent executable-rule change waits instead of being
        // overwritten.
        // As the REST PATCH locks it.
        const [existing] = await db.select().from(softwarePolicies).where(and(...conditions)).limit(1).for('no key update');
        if (!existing) return JSON.stringify({ error: 'Software policy not found or access denied' });

        // Partner-wide templates are readable partner-wide but administrable
        // only with the partner-wide capability (same gate as the HTTP route).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide software policy requires full partner org access (orgAccess must be "all")' });
        }

        // #6960: a generated (security_agents) policy is owned by its config policy.
        const managed = await managedSoftwarePolicyRefusal(existing);
        if (managed) return JSON.stringify(managed);

        // Merged up front, so every check below judges the rules that are stored.
        const existingRules = (existing.rules ?? {}) as StoredSoftwareRules;
        const givenRules = input.rules ? input.rules as Record<string, unknown> : undefined;
        const nextMode = typeof input.mode === 'string' ? input.mode : existing.mode;
        // A change of mode alone writes the kept rules too: their `since` starts again or goes.
        const nextRules = givenRules || nextMode !== existing.mode
          ? mergeSoftwareRulesUpdate(existing, givenRules ?? {}, nextMode)
          : undefined;

        // #7947: judged only when the mode or the rules change, over the
        // resulting pair, so a rename is never refused for what is stored.
        if (typeof input.mode === 'string' || nextRules) {
          const updateKeyModeRefusal = softwareRuleKeyModeRefusal(
            nextMode,
            nextRules ?? existing.rules,
            existing,
            givenRules,
            listsNotReady,
          );
          if (updateKeyModeRefusal) return updateKeyModeRefusal;
        }
        const updateAutoRemoveRefusal = await softwareAutoRemoveRefusal(
          auth,
          {
            mode: existing.mode,
            enforceMode: existing.enforceMode,
            isActive: existing.isActive,
            rules: existing.rules,
            remediationOptions: existing.remediationOptions,
          },
          {
            mode: typeof input.mode === 'string' ? input.mode : undefined,
            enforceMode: typeof input.enforceMode === 'boolean' ? input.enforceMode : undefined,
            isActive: typeof input.isActive === 'boolean' ? input.isActive : undefined,
            rules: nextRules,
            // As the write below: an absent or empty value keeps the stored options.
            remediationOptions: input.remediationOptions ? input.remediationOptions : undefined,
          },
          SOFTWARE_RULE_LISTS.filter((list) => Array.isArray(givenRules?.[list])),
        );
        if (updateAutoRemoveRefusal) return updateAutoRemoveRefusal;

        // Contract-A D4: AI callers may never arm software installation.
        if (remediationOptionsArmsAutoInstall(input.remediationOptions)) {
          return JSON.stringify({ error: AI_AUTO_INSTALL_REFUSAL_MESSAGE });
        }

        // The HTTP route's PAM-authority check (#5480), judged over the
        // post-write state: switching the mode of a policy carrying
        // rules.executable[], or setting such a policy active again, needs
        // pam.manage_policy + MFA from the person behind the session. This
        // tool cannot express executable[] rules; a rules replacement keeps
        // the stored ones (below), so they are untouched here.
        const execStored = { mode: existing.mode, executable: existingRules.executable, isActive: existing.isActive };
        const execPatch = {
          mode: typeof input.mode === 'string' ? input.mode : undefined,
          executable: undefined,
          isActive: typeof input.isActive === 'boolean' ? input.isActive : undefined,
        };
        if (willChangePamGovernedExecutableRules(execStored, execPatch)) {
          // Loaded on use: the permission lookup pulls the schema barrel.
          const { aiCallerExecutableRulesRefusal } = await import('./softwarePolicyExecutableRulesAuthorization');
          const execRulesRefusal = await aiCallerExecutableRulesRefusal(auth, execStored, execPatch);
          if (execRulesRefusal) return JSON.stringify({ error: execRulesRefusal });
        }

        const carriedListRefusal = carriedSoftwareListRefusal(existing, input.mode, givenRules);
        if (carriedListRefusal) return JSON.stringify(carriedListRefusal);
        // As manage_software_policy: a policy that installs by itself after this write is not the
        // assistant's to change. Options in the call that turn it on are refused above.
        const installs = !input.remediationOptions && remediationOptionsArmsAutoInstall(existing.remediationOptions)
          && (input.mode ?? existing.mode) !== 'audit' && (input.enforceMode ?? existing.enforceMode) === true;
        if (installs && !isPureDeactivation(existing, input)) return JSON.stringify({ error: AI_INSTALL_ARMED_POLICY_REFUSAL_MESSAGE });

        const updates: Record<string, unknown> = {
          updatedAt: new Date(),
          // Site-ceiling gate contract §3: this AI-tool write bypasses
          // routes/softwarePolicies.ts, so it needs its own bump.
          approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
        };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.description === 'string') updates.description = input.description;
        if (typeof input.mode === 'string') updates.mode = input.mode;
        if (nextRules) updates.rules = nextRules;
        if (typeof input.enforceMode === 'boolean') updates.enforceMode = input.enforceMode;
        if (input.remediationOptions) updates.remediationOptions = input.remediationOptions;
        if (typeof input.isActive === 'boolean') updates.isActive = input.isActive;

        const notReady = nextRules ? await saveListAnswersNotReadyUnderLock(existing.rules, nextRules) : null;
        if (notReady) return JSON.stringify(notReady.body);

        // Compare-and-set on the generation of the row the gates above judged
        // (#8959 W4a), as the REST PATCH does.
        const written = await db.update(softwarePolicies).set(updates)
          .where(and(
            eq(softwarePolicies.id, existing.id),
            eq(softwarePolicies.approvalGeneration, existing.approvalGeneration),
          ))
          .returning({
            mode: softwarePolicies.mode,
            enforceMode: softwarePolicies.enforceMode,
            isActive: softwarePolicies.isActive,
            rules: softwarePolicies.rules,
            remediationOptions: softwarePolicies.remediationOptions,
          });
        if (written.length === 0) {
          return JSON.stringify({ error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE });
        }
        // As the REST PATCH: a policy that is turned off ends the elevations it approved.
        if (existing.isActive && input.isActive === false) {
          const { cleanupSoftwarePolicyElevations } = await import('./softwarePolicyService');
          await db.transaction((tx) => cleanupSoftwarePolicyElevations(tx, existing.id));
        }
        // #14736: as the REST PATCH, the titles this save stopped removing lose
        // their queued automatic uninstalls, in the tool call's transaction
        // (safeHandler's savepoint). Loaded on use: it pulls the schema barrel.
        let disarmCancel = { names: [] as string[], cancelled: 0 };
        if (disarmsRemoval(existing, written[0]!)) {
          const { cancelDisarmedPolicyUninstalls } = await import('./softwarePolicyUninstallCancel');
          disarmCancel = await cancelDisarmedPolicyUninstalls({
            policy: existing, before: existing, after: written[0]!, reason: 'policy_update',
          });
        }
        // #15435: as the REST PATCH, off or on again, its wait starts anew.
        if (typeof input.isActive === 'boolean' && input.isActive !== existing.isActive) {
          const { markPolicyOutOfForce } = await import('./softwarePolicyService');
          await db.transaction((tx) => markPolicyOutOfForce(tx, existing.id));
        }

        const ruleLists = ruleListChanges(existing.rules, givenRules, nextRules);
        auditSoftwarePolicyToolEvent(auth, 'manage_software_policies', {
          orgId: existing.orgId,
          partnerId: existing.partnerId,
          policyId: existing.id,
          policyName: (updates.name as string | undefined) ?? existing.name,
          policyAuditAction: 'policy_updated',
          auditLogAction: 'software_policy.update',
          details: {
            // Derived from the columns actually written, not raw `input` (which
            // also carries routing keys like `action`/`policyId`).
            updatedFields: Object.keys(updates).filter(
              (field) => field !== 'updatedAt' && field !== 'approvalGeneration'
            ),
            ...(Object.keys(ruleLists).length > 0 ? { ruleLists } : {}),
            ...summarizeEnforcementChange(input),
          },
        });
        if (disarmCancel.cancelled > 0) auditToolDisarmCancel(
          auth,
          'manage_software_policies',
          { ...existing, name: (updates.name as string | undefined) ?? existing.name },
          'policy_update',
          disarmCancel,
        );

        return JSON.stringify({ success: true, message: `Software policy "${existing.name}" updated` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 3. manage_peripheral_policies — Peripheral Control Policies
  // ============================================

  registerTool({
    tier: 1,
    domain: 'security',
    searchHint: 'USB, Bluetooth and Thunderbolt control policies: list, get, create, update',
    definition: {
      name: 'manage_peripheral_policies',
      description: 'Manage peripheral control policies (USB, Bluetooth, Thunderbolt). Create a peripheral policy first, then link it to a configuration policy\'s peripheral_control feature via manage_policy_feature_link with featureType "peripheral_control" and featurePolicyId. Actions: list, get, create, update.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update'], description: 'Action to perform' },
          policyId: { type: 'string', description: 'Peripheral policy UUID (required for get/update)' },
          name: { type: 'string', description: 'Policy name (required for create)' },
          deviceClass: { type: 'string', enum: ['storage', 'all_usb', 'bluetooth', 'thunderbolt'], description: 'Device class to control (required for create)' },
          action_type: { type: 'string', enum: ['allow', 'block', 'read_only', 'alert'], description: 'Action to take (required for create). Named action_type to avoid collision with action param.' },
          exceptions: { type: 'array', items: { type: 'object' }, description: 'Exception rules: [{ vendor?, product?, serialNumber?, allow: true, reason?, expiresAt? }]' },
          isActive: { type: 'boolean', description: 'Active state (for update)' },
          limit: { type: 'number', description: 'Max results for list (default 25, max 100)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new policy (create only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_peripheral_policies', async (input, auth, context) => {
      const action = input.action as string;
      // Reads (list/get) are not gated by the site-ceiling — only create/update/delete.
      if (action !== 'list' && action !== 'get' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = peripheralPolicyWhere(auth);
        if (oc) conditions.push(oc);

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: peripheralPolicies.id,
          name: peripheralPolicies.name,
          deviceClass: peripheralPolicies.deviceClass,
          action: peripheralPolicies.action,
          isActive: peripheralPolicies.isActive,
          exceptions: peripheralPolicies.exceptions,
          createdAt: peripheralPolicies.createdAt,
        }).from(peripheralPolicies)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(peripheralPolicies.updatedAt))
          .limit(limit);

        return JSON.stringify({
          policies: rows,
          showing: rows.length,
          hint: 'Use a policy id with manage_policy_feature_link featureType "peripheral_control" and featurePolicyId to link to a configuration policy.',
        });
      }

      if (action === 'get') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
        const conditions: SQL[] = [eq(peripheralPolicies.id, input.policyId as string)];
        const oc = peripheralPolicyWhere(auth);
        if (oc) conditions.push(oc);

        const [policy] = await db.select().from(peripheralPolicies).where(and(...conditions)).limit(1);
        if (!policy) return JSON.stringify({ error: 'Peripheral policy not found or access denied' });
        return JSON.stringify({ policy });
      }

      if (action === 'create') {
        // #6911: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        const resolvedPeripheralOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedPeripheralOrg.orgId) return JSON.stringify({ error: resolvedPeripheralOrg.error ?? 'Organization context required' });
        const orgId = resolvedPeripheralOrg.orgId;
        if (!input.name) return JSON.stringify({ error: 'name is required' });
        if (!input.deviceClass) return JSON.stringify({ error: 'deviceClass is required (storage, all_usb, bluetooth, thunderbolt)' });
        if (!input.action_type) return JSON.stringify({ error: 'action_type is required (allow, block, read_only, alert)' });

        const rows = await db.insert(peripheralPolicies).values({
          orgId,
          name: input.name as string,
          deviceClass: input.deviceClass as any,
          action: input.action_type as any,
          targetType: 'organization' as any,
          targetIds: {} as any,
          exceptions: (input.exceptions as any[]) ?? [],
          isActive: input.isActive !== false,
          createdBy: auth.user.id,
        }).returning();
        const policy = rows[0];
        if (!policy) return JSON.stringify({ error: 'Failed to create peripheral policy' });

        const affectedDeviceIds = await resolvePeripheralPolicyDeviceIds(policy);
        schedulePeripheralPolicyDevicesAfterCommit(affectedDeviceIds, 'ai-prereq-create');

        return JSON.stringify({
          success: true,
          policyId: policy.id,
          name: policy.name,
          hint: 'Now link this policy to a configuration policy using manage_policy_feature_link with featureType "peripheral_control" and featurePolicyId: "' + policy.id + '"',
        });
      }

      if (action === 'update') {
        if (!input.policyId) return JSON.stringify({ error: 'policyId is required' });
        const conditions: SQL[] = [eq(peripheralPolicies.id, input.policyId as string)];
        const oc = peripheralPolicyWhere(auth);
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(peripheralPolicies).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Peripheral policy not found or access denied' });

        // Partner-wide templates are administrable only with the partner-wide
        // capability (same gate as the HTTP route, #2131).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide peripheral policy requires full partner org access (orgAccess must be "all")' });
        }

        const oldDeviceIds = await resolvePeripheralPolicyDeviceIds(existing);

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.deviceClass === 'string') updates.deviceClass = input.deviceClass;
        if (typeof input.action_type === 'string') updates.action = input.action_type;
        if (input.exceptions) updates.exceptions = input.exceptions;
        if (typeof input.isActive === 'boolean') updates.isActive = input.isActive;

        await db.update(peripheralPolicies).set(updates).where(eq(peripheralPolicies.id, existing.id));
        const updatedSnapshot = { ...existing, ...updates };
        const newDeviceIds = await resolvePeripheralPolicyDeviceIds(updatedSnapshot);
        schedulePeripheralPolicyDevicesAfterCommit(
          [...new Set([...oldDeviceIds, ...newDeviceIds])],
          'ai-prereq-update',
        );
        return JSON.stringify({ success: true, message: `Peripheral policy "${existing.name}" updated` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 3b. manage_backup_profiles — Backup Selection Profiles (spec 2026-07-13)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup selection profiles, files, System State, SQL Server and Hyper-V: list, get, create, update, delete',
    definition: {
      name: 'manage_backup_profiles',
      description: 'Manage org-owned or partner-wide backup selection profiles: files, System State, SQL Server and Hyper-V. Profiles define what to protect; manage_policy_feature_link sets policy schedule, retention and destination. Actions: list, get, create, update, delete.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'delete'], description: 'Action to perform' },
          profileId: { type: 'string', description: 'Backup profile UUID (required for get/update/delete)' },
          name: { type: 'string', description: 'Profile name (required for create)' },
          description: { type: 'string', description: 'Optional description' },
          ownerScope: { type: 'string', enum: ['organization', 'partner'], description: 'create only: "organization" (default; needs orgId unless you can access exactly one organization) or "partner" ("all orgs" — requires full partner access)' },
          selections: { type: 'object', description: 'Backup sources: file, system_image, mssql, hyperv. At least one enabled; file requires paths.' },
          isActive: { type: 'boolean', description: 'Active state' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new profile (create with ownerScope "organization" only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_backup_profiles', async (input, auth) => {
      const action = input.action as string;
      const mfaError = mfaGatedToolError('manage_backup_profiles', action, auth);
      if (mfaError) return mfaError;
      // Reads (list/get) are not gated by the site-ceiling — only create/update/delete.
      if (action !== 'list' && action !== 'get' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'list') {
        const where = backupProfileWhere(auth);
        const rows = await db
          .select({
            id: backupProfiles.id,
            name: backupProfiles.name,
            description: backupProfiles.description,
            orgId: backupProfiles.orgId,
            partnerId: backupProfiles.partnerId,
            selections: backupProfiles.selections,
            isActive: backupProfiles.isActive,
          })
          .from(backupProfiles)
          .where(where)
          .orderBy(desc(backupProfiles.updatedAt))
          .limit(100);
        return JSON.stringify({
          profiles: rows.map((row) => ({
            ...row,
            scope: row.partnerId ? 'partner (all orgs)' : 'organization',
          })),
          hint: 'Link a profile with manage_policy_feature_link featureType "backup", featurePolicyId = profile id.',
        });
      }

      if (action === 'get') {
        if (!input.profileId) return JSON.stringify({ error: 'profileId is required' });
        const conditions: SQL[] = [eq(backupProfiles.id, input.profileId as string)];
        const where = backupProfileWhere(auth);
        if (where) conditions.push(where);
        const [profile] = await db.select().from(backupProfiles).where(and(...conditions)).limit(1);
        if (!profile) return JSON.stringify({ error: 'Backup profile not found or access denied' });
        const [usage] = await db
          .select({ count: sql<number>`count(*)` })
          .from(configPolicyBackupSettings)
          .where(eq(configPolicyBackupSettings.backupProfileId, profile.id));
        return JSON.stringify({ profile, inUseByPolicies: Number(usage?.count ?? 0) });
      }

      if (action === 'create') {
        if (!input.name) return JSON.stringify({ error: 'name is required' });
        if (!input.selections) return JSON.stringify({ error: 'selections is required' });
        const parsed = backupProfileSelectionsSchema.safeParse(input.selections);
        if (!parsed.success) {
          return JSON.stringify({ error: 'Invalid selections', issues: parsed.error.issues });
        }
        let owner: { orgId: string | null; partnerId: string | null };
        if (input.ownerScope === 'partner') {
          if (!auth.partnerId || !canManagePartnerWidePolicies(auth)) {
            return JSON.stringify({ error: 'Partner-wide backup profiles require full partner org access' });
          }
          owner = { orgId: null, partnerId: auth.partnerId };
        } else {
          const resolvedProfileOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
          if (!resolvedProfileOrg.orgId) return JSON.stringify({ error: resolvedProfileOrg.error ?? 'Organization context required' });
          owner = { orgId: resolvedProfileOrg.orgId, partnerId: null };
        }
        const [profile] = await db
          .insert(backupProfiles)
          .values({
            orgId: owner.orgId,
            partnerId: owner.partnerId,
            name: input.name as string,
            description: (input.description as string) ?? null,
            selections: parsed.data,
            isActive: input.isActive !== false,
          })
          .returning();
        if (!profile) return JSON.stringify({ error: 'Failed to create backup profile' });
        return JSON.stringify({
          success: true,
          profileId: profile.id,
          scope: profile.partnerId ? 'partner (all orgs)' : 'organization',
          hint: 'Link it with manage_policy_feature_link featureType "backup", featurePolicyId: "' + profile.id + '"',
        });
      }

      if (action === 'update') {
        if (!input.profileId) return JSON.stringify({ error: 'profileId is required' });
        const conditions: SQL[] = [eq(backupProfiles.id, input.profileId as string)];
        const where = backupProfileWhere(auth);
        if (where) conditions.push(where);
        const [existing] = await db.select().from(backupProfiles).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Backup profile not found or access denied' });
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide backup profile requires full partner org access' });
        }
        const updateData: Record<string, unknown> = { updatedAt: new Date() };
        if (input.name !== undefined) updateData.name = input.name;
        if (input.description !== undefined) updateData.description = input.description;
        if (input.isActive !== undefined) updateData.isActive = input.isActive;
        if (input.selections !== undefined) {
          const parsed = backupProfileSelectionsSchema.safeParse(input.selections);
          if (!parsed.success) {
            return JSON.stringify({ error: 'Invalid selections', issues: parsed.error.issues });
          }
          updateData.selections = parsed.data;
        }
        const [updated] = await db
          .update(backupProfiles)
          .set(updateData)
          .where(eq(backupProfiles.id, existing.id))
          .returning();
        // Under forced RLS a write that matches nothing is a silent no-op, not
        // a throw — safeHandler would never see it. Never tell the model the
        // update landed when it didn't.
        if (!updated) {
          return JSON.stringify({ error: 'Backup profile not found or access denied' });
        }
        // W03 quorum QW6 (#6757): the approver saw only the new values, so
        // return what was replaced — the change can be undone from here.
        return JSON.stringify({
          success: true,
          profile: updated,
          previous: {
            name: existing.name,
            description: existing.description,
            selections: existing.selections,
            isActive: existing.isActive,
          },
        });
      }

      if (action === 'delete') {
        if (!input.profileId) return JSON.stringify({ error: 'profileId is required' });
        const conditions: SQL[] = [eq(backupProfiles.id, input.profileId as string)];
        const where = backupProfileWhere(auth);
        if (where) conditions.push(where);
        const [existing] = await db.select().from(backupProfiles).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Backup profile not found or access denied' });
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Deleting a partner-wide backup profile requires full partner org access' });
        }
        const [usage] = await db
          .select({ count: sql<number>`count(*)` })
          .from(configPolicyBackupSettings)
          .where(eq(configPolicyBackupSettings.backupProfileId, existing.id));
        const inUse = Number(usage?.count ?? 0);
        if (inUse > 0) {
          return JSON.stringify({ error: `Backup profile is in use by ${inUse} configuration polic${inUse === 1 ? 'y' : 'ies'} — unlink it first` });
        }
        const deleted = await db
          .delete(backupProfiles)
          .where(eq(backupProfiles.id, existing.id))
          .returning({ id: backupProfiles.id });
        if (deleted.length === 0) {
          return JSON.stringify({ error: 'Backup profile not found or access denied' });
        }
        return JSON.stringify({ success: true, deleted: existing.name });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 4. manage_backup_configs — Backup Configurations
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup storage provider configurations: list, get, create, update',
    definition: {
      name: 'manage_backup_configs',
      description: 'Manage backup storage configurations; manage_backup_profiles defines selections. Use config IDs as inlineSettings.destinationConfigId with manage_policy_feature_link. Jobs: query_backups; on-demand runs: trigger_backup. Actions: list, get, create, update.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update'], description: 'Action to perform' },
          configId: { type: 'string', description: 'Backup config UUID (required for get/update)' },
          name: { type: 'string', description: 'Config name (required for create)' },
          type: { type: 'string', enum: ['file', 'system_image', 'database', 'application'], description: 'Backup type (required for create)' },
          provider: { type: 'string', enum: ['s3', 'local'], description: 'Storage provider (required for create)' },
          providerConfig: { type: 'object', description: 'Provider settings. S3: { bucket, region, accessKey, secretKey, endpoint? }. Local: { path }' },
          schedule: { type: 'object', description: 'Schedule config: { frequency: "daily"|"weekly"|"monthly", time: "02:00", dayOfWeek?, dayOfMonth? }' },
          retention: { type: 'object', description: 'Retention config: { days: 30, versions: 5 }' },
          compression: { type: 'boolean', description: 'Enable compression (default: true)' },
          encryption: { type: 'boolean', description: 'Enable encryption (default: true)' },
          isActive: { type: 'boolean', description: 'Active state (for update)' },
          limit: { type: 'number', description: 'Max results for list (default 25, max 100)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new backup config (create only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_backup_configs', async (input, auth) => {
      const action = input.action as string;
      const mfaError = mfaGatedToolError('manage_backup_configs', action, auth);
      if (mfaError) return mfaError;
      // Reads (list/get) are not gated by the site-ceiling — only create/update/delete.
      if (action !== 'list' && action !== 'get' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if ((action === 'create' || action === 'update') && input.providerConfig) {
        // Same refusal as the REST schema (routes/backup/schemas.ts): a value
        // already in the stored encrypted format would be opened by the server
        // as if it had sealed it itself.
        const presealed = findCiphertextShapedValue(input.providerConfig);
        if (presealed) {
          return JSON.stringify({ error: `providerConfig.${presealed}: destination settings cannot contain values in the internal encrypted format` });
        }
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = orgWhere(auth, backupConfigs.orgId);
        if (oc) conditions.push(oc);

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: backupConfigs.id,
          name: backupConfigs.name,
          type: backupConfigs.type,
          provider: backupConfigs.provider,
          isActive: backupConfigs.isActive,
          compression: backupConfigs.compression,
          encryption: backupConfigs.encryption,
          createdAt: backupConfigs.createdAt,
        }).from(backupConfigs)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(backupConfigs.updatedAt))
          .limit(limit);

        return JSON.stringify({
          configs: rows,
          showing: rows.length,
          hint: 'Use a config id with manage_policy_feature_link featureType "backup" and featurePolicyId to link to a configuration policy.',
        });
      }

      if (action === 'get') {
        if (!input.configId) return JSON.stringify({ error: 'configId is required' });
        const conditions: SQL[] = [eq(backupConfigs.id, input.configId as string)];
        const oc = orgWhere(auth, backupConfigs.orgId);
        if (oc) conditions.push(oc);

        const [config] = await db.select().from(backupConfigs).where(and(...conditions)).limit(1);
        if (!config) return JSON.stringify({ error: 'Backup config not found or access denied' });
        // Redact sensitive provider config fields
        const safeConfig = { ...config, providerConfig: config.providerConfig ? redactProviderConfig(config.providerConfig) : null };
        return JSON.stringify({ config: safeConfig });
      }

      if (action === 'create') {
        const resolvedConfigOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedConfigOrg.orgId) return JSON.stringify({ error: resolvedConfigOrg.error ?? 'Organization context required' });
        const orgId = resolvedConfigOrg.orgId;
        // Neither Breeze-managed org (holding, Quick Support) takes configuration.
        const managedOrg = await managedOrgRefusal(orgId);
        if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });
        if (!input.name) return JSON.stringify({ error: 'name is required' });
        if (!input.type) return JSON.stringify({ error: 'type is required (file, system_image, database, application)' });
        if (!input.provider) return JSON.stringify({ error: 'provider is required (s3 or local)' });
        if (!input.providerConfig) return JSON.stringify({ error: 'providerConfig is required (provider-specific settings)' });

        let providerConfig = input.providerConfig as Record<string, unknown>;
        const createTargetError = localDestinationTargetError(input.provider, providerConfig);
        if (createTargetError) return JSON.stringify({ error: createTargetError });
        if (input.provider === 's3') {
          const resolved = resolveS3ProviderConfig(providerConfig);
          if ('error' in resolved) return JSON.stringify({ error: resolved.error });
          providerConfig = resolved.value;
        }

        // The destination and its key record are written in one transaction.
        // The history module is loaded on use: it pulls in storage code this
        // tool registry does not otherwise need.
        const { recordCredentialChange } = await import('./backupStorageCredentialHistory');
        const config = await withDbTransaction(async () => {
          const rows = await db.insert(backupConfigs).values({
            orgId,
            name: input.name as string,
            type: input.type as any,
            provider: input.provider as any,
            providerConfig: providerConfig as any,
            schedule: (input.schedule as any) ?? null,
            retention: (input.retention as any) ?? null,
            compression: input.compression !== false,
            encryption: input.encryption !== false,
            isActive: input.isActive !== false,
          }).returning();
          const created = rows[0];
          if (created) {
            // A key configured from now on has never been sent to a device.
            await recordCredentialChange({
              orgId,
              configId: created.id,
              previous: null,
              next: { provider: created.provider, providerConfig: created.providerConfig },
            });
          }
          return created;
        });
        if (!config) return JSON.stringify({ error: 'Failed to create backup config' });

        return JSON.stringify({
          success: true,
          configId: config.id,
          name: config.name,
          hint: 'Now link this config to a configuration policy using manage_policy_feature_link with featureType "backup" and featurePolicyId: "' + config.id + '"',
        });
      }

      if (action === 'update') {
        if (!input.configId) return JSON.stringify({ error: 'configId is required' });
        const conditions: SQL[] = [eq(backupConfigs.id, input.configId as string)];
        const oc = orgWhere(auth, backupConfigs.orgId);
        if (oc) conditions.push(oc);

        // Locked: the key change recorded below compares against exactly this
        // state, and a concurrent change waits for this one to commit.
        const [existing] = await db.select().from(backupConfigs).where(and(...conditions)).limit(1).for('update');
        if (!existing) return JSON.stringify({ error: 'Backup config not found or access denied' });
        // Neither Breeze-managed org takes configuration, on update as on
        // create (same refusal as the HTTP route).
        const managedOrg = await managedOrgRefusal(existing.orgId);
        if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });

        const updates: Record<string, unknown> = {
          updatedAt: new Date(),
          // Site-ceiling gate contract §3: this AI-tool write is a second
          // (non-route) write path to backup_configs and needs its own bump.
          approvalGeneration: bumpApprovalGeneration(backupConfigs.approvalGeneration),
        };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.type === 'string') updates.type = input.type;
        if (typeof input.provider === 'string') updates.provider = input.provider;
        if (input.providerConfig) {
          const targetProvider = typeof input.provider === 'string' ? input.provider : existing.provider;
          const incomingProviderConfig = input.providerConfig as Record<string, unknown>;
          const existingProviderConfig = isRecord(existing.providerConfig) ? existing.providerConfig : {};

          // Same origin-binding contract as credentialOriginBinding.ts: an S3
          // endpoint change must not carry the stored access/secret key
          // forward to a new destination without re-entering it.
          if (targetProvider === 's3') {
            const storedHasAccessKey = typeof existingProviderConfig.accessKey === 'string' && existingProviderConfig.accessKey.length > 0;
            const storedHasSecretKey = typeof existingProviderConfig.secretKey === 'string' && existingProviderConfig.secretKey.length > 0;
            if (
              (storedHasAccessKey || storedHasSecretKey)
              && s3EndpointOriginChanged(existingProviderConfig.endpoint, incomingProviderConfig.endpoint)
            ) {
              const hasFreshAccessKey = typeof incomingProviderConfig.accessKey === 'string'
                && incomingProviderConfig.accessKey.length > 0
                && !isRedactedSecretMarker(incomingProviderConfig.accessKey);
              const hasFreshSecretKey = typeof incomingProviderConfig.secretKey === 'string'
                && incomingProviderConfig.secretKey.length > 0
                && !isRedactedSecretMarker(incomingProviderConfig.secretKey);
              if (!hasFreshAccessKey || !hasFreshSecretKey) {
                return JSON.stringify({ error: 'Changing the storage endpoint requires re-entering the access key and secret key' });
              }
            }
          }

          // Merge against the stored config the way the REST route does
          // (preserveSecretFields) instead of replacing providerConfig
          // wholesale — an endpoint-only or bucket-only update must not
          // silently delete the stored credentials for fields it never
          // mentioned.
          const mergedProviderConfig = preserveSecretFields(incomingProviderConfig, existingProviderConfig) as Record<string, unknown>;

          if (targetProvider === 's3') {
            const resolved = resolveS3ProviderConfig(mergedProviderConfig, { storedPrefix: existingProviderConfig.prefix });
            if ('error' in resolved) return JSON.stringify({ error: resolved.error });
            updates.providerConfig = resolved.value;
          } else {
            updates.providerConfig = mergedProviderConfig;
          }
        }
        if (input.schedule) updates.schedule = input.schedule;
        if (input.retention) updates.retention = input.retention;
        if (typeof input.compression === 'boolean') updates.compression = input.compression;
        if (typeof input.encryption === 'boolean') updates.encryption = input.encryption;
        if (typeof input.isActive === 'boolean') updates.isActive = input.isActive;

        const destinationChanged = updates.provider !== undefined || updates.providerConfig !== undefined;
        if (destinationChanged) {
          const updateTargetError = localDestinationTargetError(
            (updates.provider as string | undefined) ?? existing.provider,
            updates.providerConfig ?? existing.providerConfig,
          );
          if (updateTargetError) return JSON.stringify({ error: updateTargetError });
        }
        const { recordCredentialChange } = destinationChanged
          ? await import('./backupStorageCredentialHistory')
          : { recordCredentialChange: null };
        // The change and its key record are written in one transaction.
        await withDbTransaction(async () => {
          await db.update(backupConfigs).set(updates).where(eq(backupConfigs.id, existing.id));
          if (recordCredentialChange) {
            // A replaced key stays listed until there is evidence it was disabled.
            await recordCredentialChange({
              orgId: existing.orgId,
              configId: existing.id,
              previous: { provider: existing.provider, providerConfig: existing.providerConfig },
              next: {
                provider: (updates.provider as string | undefined) ?? existing.provider,
                providerConfig: updates.providerConfig ?? existing.providerConfig,
              },
            });
          }
        });
        return JSON.stringify({ success: true, message: `Backup config "${existing.name}" updated` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });
}
