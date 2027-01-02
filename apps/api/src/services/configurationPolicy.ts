import { randomUUID } from 'node:crypto';
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { db } from '../db';
import { readWithPartnerAxisVisibility } from '../db/partnerAxisRead';
import { withDevicePartnerPolicyVisibility } from './configPolicyOwnership';
import { assertSecurityAgentsLinkWrite } from './securityAgents/securityAgentsLinkWrite';
import { assertOemUpdatesLinkWrite } from './oemUpdates/oemUpdatesLinkWrite';
import {
  assertPatchBitLockerLinkWrite,
  patchBitLockerTurnsOn,
  patchSettingsSuspendBitLocker,
} from './patchBitLockerLinkWrite';
import { armsBeyond, hasArmedCategory, QUIET_PERIOD_MINUTES } from '@breeze/shared';
import { automationSettingsActOnDevices } from './automationDeviceActing';
import { softwarePolicyExecutableRulesInForce } from './configPolicyExecutableRules';
import { syncManagedSoftwarePolicy } from './securityAgents/managedPolicyGenerator';
import {
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyEffectiveFeatureLinks,
  configPolicyAssignments,
  configPolicyAlertRules,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyComplianceRules,
  configPolicyPatchSettings,
  configPolicyMaintenanceSettings,
  configPolicyEventLogSettings,
  configPolicyHardwareMonitoringSettings,
  configPolicyTimeSyncSettings,
  configPolicyWorkloadInventorySettings,
  configPolicySensitiveDataSettings,
  configPolicyMonitoringSettings,
  configPolicyMonitoringWatches,
  configPolicyRemoteAccessSettings,
  configPolicyBackupSettings,
  configPolicyOnedriveSettings,
  configPolicyOnedriveLibraries,
  configPolicyMonitors,
  devices,
  deviceGroups,
  organizations,
  sites,
  patchPolicies,
  backupConfigs,
  backupProfiles,
  securityPolicies,
  automationPolicies,
  maintenanceWindows,
  softwarePolicies,
  sensitiveDataPolicies,
  peripheralPolicies,
} from '../db/schema';
import { and, eq, desc, or, isNull, isNotNull, sql, inArray, notInArray, asc, getTableColumns, SQL } from 'drizzle-orm';
import { canManagePartnerWidePolicies, PartnerWideWriteDeniedError } from './partnerWideAccess';
import { schedulePatchComplianceMarks } from './patchCompliance/marks';
import { policyAccessCondition, policyReadCondition } from './configPolicyReadScope';
import { appliesToOrgCondition, notAppliedCondition } from './configPolicyListFilters';
import { buildRoleOsFilterConditions } from './featureConfigResolver';
import {
  InvalidParentPolicyError,
  isCompatibleParent,
  PolicyHasChildrenError,
} from './configPolicyOwnership';
import { pgErrorCode, pgErrorConstraint, isPgForeignKeyViolationCode } from '../utils/pgErrors';
import { chosenOrder, textOrder } from '../utils/listSort';
import { captureException } from './sentry';
import { z } from 'zod';
import {
  backupExcludePatternsSchema,
  hypervStagingDirSchema,
  complianceItemName,
  configFeatureInlineSettingsSchema,
  duplicateComplianceItemNameMessage,
  duplicateComplianceItemNames,
  overlongComplianceItemNameMessage,
  overlongComplianceItemNames,
  deviceLifecycleInlineSettingsSchema,
  eventLogInlineSettingsSchema,
  hardwareMonitoringInlineSettingsSchema,
  maintenanceInlineSettingsSchema,
  monitorsInlineSettingsSchema,
  monitorsInheritanceSchema,
  onedriveHelperInlineSettingsSchema,
  remoteAccessInlineSettingsSchema as remoteAccessCapabilitySettingsSchema,
  systemProtectionInlineSettingsSchema,
  containmentInlineSettingsSchema,
  wakeOnLanInlineSettingsSchema,
  timeSyncInlineSettingsSchema,
  workloadInventoryInlineSettingsSchema,
  warrantyInlineSettingsSchema,
  warrantyHpCmslCollectionEffective,
  securityAgentsEnabledVendorRequested,
  readRecordedWarrantyHpCmslConsent,
  HP_CMSL_EULA_ID,
  type WarrantyHpCmslConsent,
} from '@breeze/shared/validators';
import type { AuthContext } from '../middleware/auth';
import { projectFeatureLinksForReader } from './configPolicyLinkProjection';
import {
  normalizePatchInlineSettings,
  tryNormalizePatchInlineSettings,
} from './configPolicyPatching';
import { resolvePartnerIdForOrg } from '../routes/patches/helpers';
import {
  uncollectableComplianceRegistryPathMessage,
  uncollectableComplianceRegistryPaths,
} from '../routes/agents/policyProbeSafety';
import { getPolicyBaselineDefaults } from './policyBaselineDefaults';
import type { AutomationAction } from './automationRuntime';
import { automationRowInEffect } from './configPolicyAutomationRows';
import {
  readItemTriggers,
  AutomationTriggerError,
  resolveItemTriggers,
  automationItemName,
  matchLiveAutomationItems,
  type ConfigPolicyTrigger,
  type LiveItemTriggers,
  type StoredTriggerRow,
} from './configPolicyAutomationTriggers';
import { ScheduleTimeZoneError, refusesScheduleTimeZone, withTrimmedTimeZone } from './scheduleTimeZone';
import {
  assertConfigPolicyCodeAuthoringAllowed,
  assertCodeHandoffAllowed,
  assertConfigPolicyCodeInEffectAllowed,
  assertInheritedCodeAllowed,
  handoffCandidatePolicyIds,
  type ConfigPolicyCodeAuthority,
} from './configPolicyCodeAuthoring';
import { assertPamInEffectChangeAuthorized, assertPamLinkWriteAuthorized } from './configPolicyPamLink';
import { lockConfigPolicies } from './configPolicyRowLock';
export {
  PAM_LINK_MANAGE_POLICY_MESSAGE,
  PamLinkWriteError,
  parentPolicyCarriesPamLink,
  policyEffectivelyCarriesPamLink,
} from './configPolicyPamLink';

/**
 * The caller's authority for a write that can put a policy into effect where it
 * did not apply before (`codeAuthorityFor` in configPolicyCodeAuthoring.ts). A
 * policy that runs a script, a command or a software deployment needs it; one
 * that runs no code ignores it, so a caller that passes none keeps working for
 * those. Narrowing writes never read it for code. A policy that carries PAM
 * settings (own or inherited) needs it for every write that changes where it
 * is in force, narrowing ones included: the next policy's settings, or the
 * organization's fallback, then decide (configPolicyPamLink.ts).
 */
export type PolicyInEffectOptions = {
  codeAuthority?: ConfigPolicyCodeAuthority | null;
};
import { scheduleComplianceAlertReconcile } from './complianceAlertReconcileTrigger';
import { scheduleOemPolicySideRefresh } from './oemUpdates/policySideRefreshTrigger';
import {
  capturePeripheralLinkDeleteScope,
  schedulePeripheralLinkReconcile,
} from './peripheralLinkReconcileTrigger';
import {
  describeQuarantineApproval,
  securityLinkAuthorityColumns,
  withoutFeatureLinkAuthority,
} from './securityScanQuarantineAuthority';
import type { SensitiveDataAuthorityValues } from './sensitiveDataPolicyAuthority';

// ============================================
// Inline settings schemas
// ============================================

// Remote access session consent/notification enums — shared between the
// consent-subset schema (decompose path, defaults applied) and the write-path
// schema (route validation, plain optionals) below.
const sessionPromptModeSchema = z.enum(['off', 'notify', 'consent']);
const consentUnavailableBehaviorSchema = z.enum(['proceed', 'block']);
const technicianIdentityLevelSchema = z.enum(['name_email', 'name', 'generic']);

// Remote access session consent/notification settings (#1694) — the SUBSET of
// the `remote_access` inlineSettings blob that decomposes into the normalized
// config_policy_remote_access_settings row. All fields default so {} is valid.
// Deliberately NOT strict: the same blob also carries the agent-facing
// capability fields (webrtcDesktop, vncRelay, clipboard*, proxy, limits — see
// remoteAccessInlineSettingsSchema in @breeze/shared/validators), which this
// pick must ignore rather than reject (#2320).
export const remoteAccessConsentSettingsSchema = z.object({
  sessionPromptMode: sessionPromptModeSchema.default('notify'),
  // A signed-in user who does not answer (or nobody signed in) blocks the
  // session unless the policy explicitly chooses to proceed.
  consentUnavailableBehavior: consentUnavailableBehaviorSchema.default('block'),
  notifyOnSessionEnd: z.boolean().default(true),
  showActiveIndicator: z.boolean().default(true),
  technicianIdentityLevel: technicianIdentityLevelSchema.default('name_email'),
  // #10190 W06 (OD-5 (c), Gate A): default ON.
  allowUserEndSession: z.boolean().default(true),
});

// Write-path validation for the WHOLE remote_access inlineSettings blob: the
// capability fields the RemoteAccessTab edits (shared validator — the same
// shape resolveRemoteAccessForDevice parses on the agent path) plus the
// consent fields above, all optional. #1694 replaced this with the
// consent-only .strict() schema, which rejected every capability-shape payload
// ("Unrecognized keys: webrtcDesktop, ...") and made the Remote Access tab
// unsavable (#2320). Non-strict on purpose: pre-existing rows can carry stale
// keys that the tab round-trips back on save — strip them, don't reject.
// Exported so routes can import the same schema (single source of truth).
export const remoteAccessInlineSettingsSchema = remoteAccessCapabilitySettingsSchema.extend({
  sessionPromptMode: sessionPromptModeSchema.optional(),
  consentUnavailableBehavior: consentUnavailableBehaviorSchema.optional(),
  notifyOnSessionEnd: z.boolean().optional(),
  showActiveIndicator: z.boolean().optional(),
  technicianIdentityLevel: technicianIdentityLevelSchema.optional(),
  allowUserEndSession: z.boolean().optional(),
});

// Exported so the route can import the same schema (single source of truth).
// uacInterceptionEnabled defaults to false on the read side (parsePamSettings)
// — capture is opt-in, so {} is well-formed and means "no capture". Non-boolean
// values are rejected to prevent a silent-inversion bug where "false" (string)
// is coerced back to the default on read-back.
// .strict() matches the posture of patch/backup: unknown keys are rejected.
export const pamInlineSettingsSchema = z
  .object({
    uacInterceptionEnabled: z.boolean().optional(),
  })
  .strict();

// Re-exported so routes/configurationPolicies/featureLinks.ts validates against
// the SAME schema the service backstop uses (mirrors pamInlineSettingsSchema).
export { deviceLifecycleInlineSettingsSchema };

// Vulnerability scanning is a single opt-in toggle (BE-16 correlation gating).
// `enabled` defaults to false so an absent/empty settings object means "off" —
// the per-device gate (resolveVulnerabilityEnabledForDevice) and the daily
// correlation job both treat no-policy / enabled:false as disabled. .strict()
// rejects unknown keys, matching pam/patch posture.
export const vulnerabilityInlineSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
  })
  .strict();

// ============================================
// Types
// ============================================

// CONFIG_FEATURE_TYPES / ConfigFeatureType live in a leaf module to avoid a
// configurationPolicy ⇄ policyBaselineDefaults import cycle (and to keep route/
// helper test suites from transitively crash-loading this service). Re-exported
// here so existing importers that read them from configurationPolicy still work.
import { CONFIG_FEATURE_TYPES, RETIRED_CONFIG_FEATURE_TYPES, isRetiredConfigFeatureType, type ConfigFeatureType, isExecutionGatedFeatureType, isRestrictOnlyFromSelfReportedGroup } from './configFeatureTypes';
import { auditRefusedExecutionGroups } from './executionTargetGating';
import { isRestrictOnlyFromNonExecutionGroup } from './peripheralStrictness';
import { executionGroupsForDevice, storedDeviceIdsForGroups } from './executionGroupMembers';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';
export { CONFIG_FEATURE_TYPES };
export type { ConfigFeatureType };
export type ConfigAssignmentLevel = 'partner' | 'organization' | 'site' | 'device_group' | 'device';

// Discriminated union so a valid result can't carry a stray error string and
// an invalid result can't omit one — every `return` in validateAssignmentTarget
// below conforms. The structured partner-group refusal carries its HTTP class;
// routes must not infer that class from human-readable error text.
export type AssignmentTargetValidation =
  | { valid: true }
  | { valid: false; error: string; code?: undefined }
  | { valid: false; error: string; code: 'PARTNER_GROUP_TARGET_UNSUPPORTED'; status: 400 };

const LEVEL_PRIORITY: Record<ConfigAssignmentLevel, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

const BREEZE_DEFAULTS_SENTINEL = 'breeze-defaults';

interface ResolvedFeature {
  featureType: ConfigFeatureType;
  featurePolicyId: string | null;
  inlineSettings: unknown;
  sourceLevel: ConfigAssignmentLevel | 'default';
  sourceTargetId: string;
  sourcePolicyId: string;
  sourcePolicyName: string;
  sourcePriority: number;
  // Provenance for inherited links (#5080). `sourcePolicyId` stays the ASSIGNED
  // policy — the assignment that won is what put this feature on the device, and
  // it is what an ownership clamp must key on. These two name the policy that
  // AUTHORED the link, and are non-null only when the link came from a parent.
  inheritedFromPolicyId: string | null;
  inheritedFromPolicyName: string | null;
  /**
   * `security_agents` only (#6960): the winning link (the PARENT's id when
   * inherited) and the software policy generated from it, null until one exists.
   * Absent on every other feature type and on the Breeze Defaults entry.
   */
  featureLinkId?: string;
  managedSoftwarePolicyId?: string | null;
}

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface EffectiveConfiguration {
  deviceId: string;
  features: Record<string, ResolvedFeature>;
  inheritanceChain: Array<{
    level: ConfigAssignmentLevel | 'default';
    targetId: string;
    policyId: string;
    policyName: string;
    priority: number;
    featureTypes: ConfigFeatureType[];
  }>;
  /**
   * Rows that may only RESTRICT the device, keyed by feature type: the row that
   * would have won for a restrict-only type (SELF_REPORTED_GROUP_RESTRICT_ONLY_
   * FEATURE_TYPES) when it comes from a device group keyed on fields the device
   * reports about itself. It is not the winner in `features`; the consumer of
   * that feature applies it on top, taking the stricter value setting by
   * setting. `peripheral_control` (#14069): the row that would have won from a
   * group the device is a stored member of but does not execute in; the
   * peripheral resolver (`peripheralEffectivePolicy.ts`) applies it per device
   * class where it is at least as strict as the winner here. Present only when
   * at least one such row exists.
   */
  restrictOnlyFeatures?: Partial<Record<ConfigFeatureType, RestrictOnlyFeature>>;
}

/**
 * A restrict-only row, with what its consumer needs to record the row in the
 * audit log when its stored settings cannot be read: the feature link and the
 * device's organization.
 */
export type RestrictOnlyFeature = ResolvedFeature & {
  featureLinkId?: string;
  deviceOrgId?: string;
  /**
   * The row comes from a reviewed group the device is a stored member of but
   * not admitted to (waiting, or dismissed): once a person admits the device it
   * applies in full. Absent for a refused group.
   */
  appliesAfterAdmission?: true;
};

// ============================================
// CRUD
// ============================================

// The two configuration-policy readers live in the leaf module
// services/configPolicyReadScope.ts (#12462 W03a): `policyAccessCondition` is
// the write-side reader, `policyReadCondition` decides which MSP-managed
// policies a caller may list, open or name. Re-exported here so routes, AI
// tools and their test mocks keep importing them from this service.
export {
  policyAccessCondition,
  policyReadCondition,
  policyAppliesToOrgsSql,
  policyViewerAccess,
  type PolicyViewerAccess,
} from './configPolicyReadScope';

// The partner-wide capability gate lives in the dependency-free leaf module
// services/partnerWideAccess.ts (so routes/workers/AI tools can import it
// without this service's schema graph). Re-exported here for back-compat:
// HTTP routes gate with it directly, and updateConfigPolicy/deleteConfigPolicy
// enforce it via PartnerWideWriteDeniedError so non-route callers (AI tools)
// are covered too.
export {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PartnerWideWriteDeniedError,
} from './partnerWideAccess';

// Inheritance errors live in the dependency-free leaf module
// services/configPolicyOwnership.ts. Re-exported here so routes and AI tools
// import them from the same place as PartnerWideWriteDeniedError.
export { InvalidParentPolicyError, PolicyHasChildrenError } from './configPolicyOwnership';

// The DB constraints that mean "this parent edge is not allowed", mapped to one
// InvalidParentPolicyError so the API never becomes an existence oracle.
// `configuration_policies_parent_policy_id_fkey` arrives as 23503 (the parent was
// deleted between the app-layer check and the insert); the rest as 23514 from
// `configuration_policies_parent_guard`. See migration
// 2026-10-12-100000-config-policy-inheritance.sql.
const INVALID_PARENT_CHECK_CONSTRAINTS: ReadonlySet<string> = new Set([
  'configuration_policies_parent_guard',
  'configuration_policies_parent_immutable',
  'configuration_policies_not_own_parent_chk',
]);

function isInvalidParentDbError(err: unknown): boolean {
  const code = pgErrorCode(err);
  const constraint = pgErrorConstraint(err) ?? '';
  if (isPgForeignKeyViolationCode(code)) return constraint === 'configuration_policies_parent_policy_id_fkey';
  if (code === '23514') return INVALID_PARENT_CHECK_CONSTRAINTS.has(constraint);
  return false;
}

// readablePolicyIds lives in services/configPolicyReadable.ts (W03a) so name
// readers outside this service can use it without this module's graph.
export { readablePolicyIds } from './configPolicyReadable';
import { readablePolicyIds } from './configPolicyReadable';


export async function createConfigPolicy(
  owner: { orgId: string; partnerId?: null } | { orgId?: null; partnerId: string },
  data: {
    name: string;
    description?: string;
    status?: 'active' | 'inactive' | 'archived';
    parentPolicyId?: string;
  },
  userId: string | null,
  executor: DbExecutor = db
) {
  const values = {
    orgId: owner.orgId ?? null,
    partnerId: owner.partnerId ?? null,
    name: data.name,
    description: data.description ?? null,
    status: data.status ?? 'active',
    createdBy: userId,
    parentPolicyId: data.parentPolicyId ?? null,
  };

  // No parent named: unchanged single-statement path. A transaction is opened
  // ONLY for the inheritance case, so the overwhelmingly common create keeps its
  // existing shape and cost.
  if (!data.parentPolicyId) {
    const [policy] = await executor.insert(configurationPolicies).values(values).returning();
    if (!policy) throw new Error('Failed to create configuration policy');
    return policy;
  }

  const parentPolicyId = data.parentPolicyId;
  return executor.transaction(async (tx) => {
    // Read the parent through the CALLER'S OWN RLS context — an org token sees a
    // partner-wide parent via configuration_policies_partner_wide_select, and
    // sees nothing of another tenant, so "not visible" collapses into the same
    // "not eligible" answer below.
    //
    // Deliberately NO row lock. A `FOR KEY SHARE` would apply the UPDATE policy,
    // which the SELECT-only partner-wide branch does not satisfy, so it would
    // break exactly the case inheritance exists for. The race a lock would close
    // — the parent being deleted between check and insert — is closed instead by
    // the FK (23503, mapped to the same 400). The other race, the parent gaining
    // a parent of its own, cannot happen: parent_policy_id is immutable.
    const [parent] = await tx
      .select({
        id: configurationPolicies.id,
        orgId: configurationPolicies.orgId,
        partnerId: configurationPolicies.partnerId,
        parentPolicyId: configurationPolicies.parentPolicyId,
      })
      .from(configurationPolicies)
      .where(eq(configurationPolicies.id, parentPolicyId))
      .limit(1);

    let orgPartnerId: string | null = null;
    if (owner.orgId) {
      const [org] = await tx
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, owner.orgId))
        .limit(1);
      orgPartnerId = org?.partnerId ?? null;
    }

    if (
      !parent
      || !isCompatibleParent(
        { orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null, orgPartnerId },
        parent,
      )
    ) {
      throw new InvalidParentPolicyError();
    }

    try {
      const [policy] = await tx.insert(configurationPolicies).values(values).returning();
      if (!policy) throw new Error('Failed to create configuration policy');
      return policy;
    } catch (err) {
      // The constraint trigger is the authority; the check above only exists to
      // make the common rejection a friendly 400 rather than a raw 23514.
      if (isInvalidParentDbError(err)) throw new InvalidParentPolicyError();
      throw err;
    }
  });
}

/**
 * One policy with its links, parent embed and children.
 *
 * `access` picks the reader (plan D13). `'write'`, the default, is
 * `policyAccessCondition`: every write path and every caller that acts on the
 * policy keeps it. `'read'` is `policyReadCondition`, which also admits an
 * org-scope caller to the MSP-managed policies that apply to its organization;
 * only read routes and read embeds pass it.
 */
export async function getConfigPolicy(
  id: string,
  auth: AuthContext,
  opts: { access?: 'read' | 'write' } = {},
) {
  const conditions: SQL[] = [eq(configurationPolicies.id, id)];
  const accessCond = opts.access === 'read' ? policyReadCondition(auth) : policyAccessCondition(auth);
  if (accessCond) conditions.push(accessCond);

  // orgName lets the UI label org-owned policies with their owning org
  // (partner-wide rows have orgId NULL, so orgName comes back NULL too).
  const [policy] = await db
    .select({ ...getTableColumns(configurationPolicies), orgName: organizations.name })
    .from(configurationPolicies)
    .leftJoin(organizations, eq(configurationPolicies.orgId, organizations.id))
    .where(and(...conditions))
    .limit(1);

  if (!policy) return null;

  // The policy's OWN links. The editor must never render inherited rows as
  // authored, so this deliberately does not go through the effective-links view.
  // The read predicate admits an org-scope caller to a partner-wide policy, so
  // the links pass through the reader projection.
  const featureLinks = projectFeatureLinksForReader(await listFeatureLinks(id), policy.orgId, auth);

  let parentPolicy:
    | {
        id: string;
        name: string;
        status: string;
        orgId: string | null;
        featureLinks: Awaited<ReturnType<typeof listFeatureLinks>>;
      }
    | null = null;
  if (policy.parentPolicyId) {
    // Deliberately NOT through policyAccessCondition. That gate hides
    // partner-wide policies from org-scoped get/list so the org UI never offers
    // to EDIT the MSP's shared policies, and it stays that way (#1724). This
    // embed is READ-ONLY, exists only for a policy the caller can already see,
    // and the parent's rows are already SELECT-visible under RLS — the same
    // visibility the agent config path relies on. Without it, an org-scoped
    // caller viewing a child of a partner-wide baseline would 404 on the parent
    // and silently render no inherited state at all.
    //
    // It also satisfies the read rule (W03a) without a filter of its own: D14
    // clause 5 admits the parent of every child the caller may read, so naming
    // this parent never names a policy the read predicate would hide.
    const [parent] = await db
      .select({
        id: configurationPolicies.id,
        name: configurationPolicies.name,
        status: configurationPolicies.status,
        orgId: configurationPolicies.orgId,
      })
      .from(configurationPolicies)
      .where(eq(configurationPolicies.id, policy.parentPolicyId))
      .limit(1);
    if (parent) {
      // Read-only display of what the child inherits: a partner-wide parent is
      // shown to organization scope through the display-safe projection.
      parentPolicy = {
        ...parent,
        featureLinks: projectFeatureLinksForReader(await listFeatureLinks(parent.id), parent.orgId, auth),
      };
    } else {
      // Not a legitimate state: the constraint trigger only ever accepted a
      // parent this policy's own tenant could see, so an unresolvable parent
      // means RLS visibility regressed (a dropped *_partner_wide_select branch,
      // an unpopulated breeze.current_partner_id, ...). Callers fail closed on
      // it, but it must not rot silently — that class of bug reaches production
      // as "config quietly stopped inheriting", with nothing in the logs.
      const message = `[configurationPolicy] policy ${id} has parent_policy_id ${policy.parentPolicyId} but the parent row is not visible to this context`;
      console.error(message);
      captureException(new Error(message));
    }
  }

  // Blast radius of editing or deleting this policy. Also what the delete route
  // needs to explain a 409. Only children the caller may read are named
  // (W03a): a partner-owned child that applies to none of the caller's orgs is
  // another customer's policy. RLS alone would show every partner-owned child.
  const childReadCond = policyReadCondition(auth);
  const childPolicies = await db
    .select({ id: configurationPolicies.id, name: configurationPolicies.name })
    .from(configurationPolicies)
    .where(childReadCond
      ? and(eq(configurationPolicies.parentPolicyId, id), childReadCond)
      : eq(configurationPolicies.parentPolicyId, id))
    .orderBy(asc(configurationPolicies.name));

  return { ...policy, featureLinks, parentPolicy, childPolicies };
}

/**
 * Root policies a new child could name as its parent, filtered server-side by
 * the ownership rule and `parent_policy_id IS NULL`.
 *
 * Names only — no links, no other tenant's rows. This is the one narrow widening
 * of org-scoped read visibility (an org caller sees their partner's partner-wide
 * policy NAMES), and it exists so an org tech can inherit the MSP baseline, which
 * is the product story. RLS remains the visibility authority; the app-layer
 * filter below only narrows to the ownership rule.
 *
 * Status is NOT filtered: an archived parent still inherits (spec — archiving a
 * baseline must not silently strip config from every child), so hiding archived
 * rows here would misrepresent what is selectable.
 */
/**
 * True when the named parent policy carries a warranty link that actually
 * delivers HP CMSL collection (#5511 W02, contract D4) — the input to the
 * create-with-parent gate in routes/configurationPolicies/crud.ts.
 *
 * Keyed on a value inside the link's JSONB, not on the presence of a link.
 * One level is all that is needed: a parent must itself be a root policy
 * (`parent_policy_id IS NULL`, see listEligibleParentPolicies), so there is no
 * grandparent to walk. A parent this context cannot see resolves to `false`
 * here, but createConfigPolicy then refuses the create outright
 * (InvalidParentPolicyError), so that is never a way around the gate.
 */
export async function parentPolicyEnablesHpCmslCollection(parentId: string): Promise<boolean> {
  const [row] = await db
    .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(
      and(
        eq(configPolicyFeatureLinks.configPolicyId, parentId),
        eq(configPolicyFeatureLinks.featureType, 'warranty')
      )
    )
    .limit(1);
  return warrantyHpCmslCollectionEffective(row?.inlineSettings);
}

/**
 * True when the warranty link IN EFFECT on a policy — its own, else the one it
 * inherits (config_policy_effective_feature_links resolves exactly that, whole
 * link, no merge: contract D5) — delivers HP CMSL collection (#5511 W02, D4).
 *
 * Used by the AI assignment tool, which has no loaded policy aggregate to read
 * links from; the HTTP assignment route reads the same answer off
 * getConfigPolicy's links instead of querying again.
 */
export async function policyEffectivelyEnablesHpCmslCollection(policyId: string): Promise<boolean> {
  const [row] = await db
    .select({ inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings })
    .from(configPolicyEffectiveFeatureLinks)
    .where(
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, policyId),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'warranty')
      )
    )
    .limit(1);
  return warrantyHpCmslCollectionEffective(row?.inlineSettings);
}

/**
 * True when the named parent policy carries an `oem_updates` link that would
 * install anything (#11070) — the input to the create-with-parent gate in
 * routes/configurationPolicies/crud.ts. One level, for the reason given on
 * parentPolicyEnablesHpCmslCollection: a parent is always a root policy, and a
 * parent this context cannot see makes createConfigPolicy refuse the create.
 */
export async function parentPolicyArmsOemUpdates(parentId: string): Promise<boolean> {
  const [row] = await db
    .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(
      and(
        eq(configPolicyFeatureLinks.configPolicyId, parentId),
        eq(configPolicyFeatureLinks.featureType, 'oem_updates')
      )
    )
    .limit(1);
  return hasArmedCategory(row?.inlineSettings);
}

/**
 * True when the `oem_updates` link in effect on a policy (its own, else its
 * parent's, whole) would install anything (#11070). For callers without a loaded
 * policy aggregate (the AI tools). FAILS CLOSED: a policy or a parent that is set
 * but not visible to this context reads as armed, because "can't tell" must not
 * read as "no parent" — the effective view alone would drop it silently.
 */
export async function policyEffectivelyArmsOemUpdates(policyId: string): Promise<boolean> {
  const [own] = await db
    .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, policyId), eq(configPolicyFeatureLinks.featureType, 'oem_updates')))
    .limit(1);
  if (own) return hasArmedCategory(own.inlineSettings);

  const [policy] = await db
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return true;
  if (!policy.parentPolicyId) return false;

  const [parent] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return true;
  return parentPolicyArmsOemUpdates(parent.id);
}

/**
 * Whether a patch link has BitLocker suspension before restarts on (#13202),
 * read as listFeatureLinks reads it: the normalized settings row wins, the
 * JSON mirror is the fallback for a link with no row (parsed like the runtime
 * parses it, so a blob that no longer parses credits nothing).
 */
async function patchLinkSuspendsBitLocker(linkId: string, mirror: unknown, executor: DbExecutor): Promise<boolean> {
  const [row] = await executor
    .select({ rebootSuspendBitLocker: configPolicyPatchSettings.rebootSuspendBitLocker })
    .from(configPolicyPatchSettings)
    .where(eq(configPolicyPatchSettings.featureLinkId, linkId))
    .limit(1);
  return row ? row.rebootSuspendBitLocker === true : patchSettingsSuspendBitLocker(mirror);
}

/** A policy's OWN patch link: whether it has suspension on, or null when it has no patch link. */
async function ownPatchLinkSuspendsBitLocker(policyId: string, executor: DbExecutor = db): Promise<boolean | null> {
  const [link] = await executor
    .select({ id: configPolicyFeatureLinks.id, inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, policyId), eq(configPolicyFeatureLinks.featureType, 'patch')))
    .limit(1);
  if (!link) return null;
  return patchLinkSuspendsBitLocker(link.id, link.inlineSettings, executor);
}

/**
 * True when the named parent policy's own patch link has BitLocker suspension
 * before restarts on (#13202): the input to the create-with-parent and
 * copy-under-parent gates. One level, for the reason given on
 * parentPolicyEnablesHpCmslCollection.
 */
export async function parentPolicyArmsPatchBitLocker(parentId: string): Promise<boolean> {
  return (await ownPatchLinkSuspendsBitLocker(parentId)) === true;
}

/**
 * BitLocker suspension in effect on a policy: its own patch link, else its
 * parent's, whole. 'none' when neither has a patch link; 'unresolved' when the
 * policy or a parent it names is not visible to this context.
 */
async function patchBitLockerInEffect(policyId: string): Promise<'on' | 'off' | 'none' | 'unresolved'> {
  const own = await ownPatchLinkSuspendsBitLocker(policyId);
  if (own !== null) return own ? 'on' : 'off';

  const [policy] = await db
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return 'unresolved';
  if (!policy.parentPolicyId) return 'none';

  const [parent] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return 'unresolved';
  const inherited = await ownPatchLinkSuspendsBitLocker(parent.id);
  if (inherited === null) return 'none';
  return inherited ? 'on' : 'off';
}

/**
 * True when the patch link in effect on a policy (its own, else its parent's,
 * whole) has BitLocker suspension before restarts on (#13202). For callers
 * without a loaded policy aggregate (the AI tools). FAILS CLOSED like
 * policyEffectivelyArmsOemUpdates: a policy or a parent that is set but not
 * visible to this context reads as on.
 */
export async function policyEffectivelyArmsPatchBitLocker(policyId: string): Promise<boolean> {
  const state = await patchBitLockerInEffect(policyId);
  return state === 'on' || state === 'unresolved';
}

/**
 * The assistant's `remove_configuration_policy_assignment` door (#13202): true
 * when removing this assignment could put BitLocker suspension before restarts
 * into effect on the devices it reaches, because a policy that takes the patch
 * settings over from it there has suspension on while the removed policy did
 * not. A person's removal is never gated; the assistant's is refused.
 *
 * "Next in line" is taken conservatively: every other active policy assigned
 * where it can take over (handoffCandidatePolicyIds), without the priority and
 * role/OS filter refinements, so a removal is refused when ANY of them
 * effectively has suspension on. Not a change: the removed policy has
 * suspension on itself, carries no patch link (it decides nothing for patch
 * there), or is not active (it applies nowhere). Fails CLOSED: a removed
 * policy this context cannot read refuses; a removed policy whose parent it
 * cannot read is judged as off (it shields nothing); a candidate whose parent
 * it cannot read reads as on.
 */
export async function assignmentRemovalExposesPatchBitLocker(
  assignment: { configPolicyId: string; level: string; targetId: string },
): Promise<boolean> {
  const [policy] = await db
    .select({ status: configurationPolicies.status })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, assignment.configPolicyId))
    .limit(1);
  if (!policy) return true;
  if (policy.status !== 'active') return false;

  const removed = await patchBitLockerInEffect(assignment.configPolicyId);
  if (removed === 'on' || removed === 'none') return false;

  return handoffExposesPatchBitLocker([
    { configPolicyId: assignment.configPolicyId, level: assignment.level, targetId: assignment.targetId },
  ]);
}

/**
 * True when a policy that can take the patch settings over at any of these
 * assignments (handoffCandidatePolicyIds, the conservative superset of next in
 * line) effectively has BitLocker suspension on. A candidate whose parent
 * this context cannot read reads as on. Each candidate is read once.
 */
async function handoffExposesPatchBitLocker(
  assignments: ReadonlyArray<{ configPolicyId: string; level: string; targetId: string }>,
): Promise<boolean> {
  const judged = new Set<string>();
  for (const { configPolicyId, level, targetId } of assignments) {
    const candidates = await handoffCandidatePolicyIds(db, configPolicyId, { level, targetId });
    for (const candidate of candidates) {
      if (judged.has(candidate)) continue;
      judged.add(candidate);
      if (await policyEffectivelyArmsPatchBitLocker(candidate)) return true;
    }
  }
  return false;
}

async function assignmentsOf(configPolicyIds: readonly string[]) {
  if (configPolicyIds.length === 0) return [];
  return db
    .select({
      configPolicyId: configPolicyAssignments.configPolicyId,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
    })
    .from(configPolicyAssignments)
    .where(inArray(configPolicyAssignments.configPolicyId, [...configPolicyIds]));
}

/**
 * The assistant's deactivate (inactive or archived) and delete doors for a
 * whole policy (#13202 review): every assignment of the policy stops applying,
 * so each target it is assigned to is handed to the next policy in line, the
 * same judgement as assignmentRemovalExposesPatchBitLocker for each of them.
 * Not a change when the policy has suspension on itself, carries no patch
 * link, or is not active. Fails CLOSED on a policy this context cannot read.
 * A person's deactivation or delete is never gated.
 *
 * Children are unaffected: a child inherits its parent's links whatever the
 * parent's status, and a policy with children cannot be deleted.
 */
export async function policyWithdrawalExposesPatchBitLocker(configPolicyId: string): Promise<boolean> {
  const [policy] = await db
    .select({ status: configurationPolicies.status })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return true;
  if (policy.status !== 'active') return false;

  const withdrawn = await patchBitLockerInEffect(configPolicyId);
  if (withdrawn === 'on' || withdrawn === 'none') return false;

  const rows = await assignmentsOf([configPolicyId]);
  return handoffExposesPatchBitLocker(rows.map((row) => ({ ...row, level: String(row.level) })));
}

/**
 * The assistant's delete of a policy's OWN patch link (#13202 review). After
 * it, the policy follows its parent's patch link whole: when that has
 * suspension on (or the parent cannot be read) it is turned on, and when the
 * parent has no patch link the policy decides nothing for patch, so its
 * devices go to the next policy in line. Every active child that inherits
 * this link (no patch link of its own) also stops deciding, whatever this
 * policy's status. True when any such handoff reaches a policy that has
 * suspension on. Not a change when the deleted link has suspension on itself.
 * Fails CLOSED on a policy or parent this context cannot read.
 */
export async function patchLinkDeleteExposesPatchBitLocker(configPolicyId: string): Promise<boolean> {
  const [policy] = await db
    .select({ status: configurationPolicies.status, parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return true;

  const deleted = await ownPatchLinkSuspendsBitLocker(configPolicyId);
  if (deleted !== false) return false;

  const undecided: string[] = [];
  if (policy.status === 'active') {
    if (!policy.parentPolicyId) {
      undecided.push(configPolicyId);
    } else {
      const [parent] = await db
        .select({ id: configurationPolicies.id })
        .from(configurationPolicies)
        .where(eq(configurationPolicies.id, policy.parentPolicyId))
        .limit(1);
      if (!parent) return true;
      const inherited = await ownPatchLinkSuspendsBitLocker(parent.id);
      if (inherited === true) return true;
      if (inherited === null) undecided.push(configPolicyId);
    }
  }

  const children = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(and(eq(configurationPolicies.parentPolicyId, configPolicyId), eq(configurationPolicies.status, 'active')));
  for (const child of children) {
    if ((await ownPatchLinkSuspendsBitLocker(child.id)) === null) undecided.push(child.id);
  }

  const rows = await assignmentsOf(undecided);
  return handoffExposesPatchBitLocker(rows.map((row) => ({ ...row, level: String(row.level) })));
}

/**
 * True when a parent's OWN `security_agents` link enables any vendor. A child
 * inherits the link whole, so creating a child of such a parent brings the
 * installs into force wherever the child is assigned.
 */
export async function parentPolicyArmsSecurityAgents(parentId: string): Promise<boolean> {
  const [row] = await db
    .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(
      and(
        eq(configPolicyFeatureLinks.configPolicyId, parentId),
        eq(configPolicyFeatureLinks.featureType, 'security_agents')
      )
    )
    .limit(1);
  return securityAgentsEnabledVendorRequested(row?.inlineSettings);
}

/**
 * True when the `security_agents` link in effect on a policy (its own, else its
 * parent's, whole) enables any vendor. For callers without a loaded policy
 * aggregate (the AI tools). FAILS CLOSED like policyEffectivelyArmsOemUpdates:
 * a policy or parent that is set but not visible reads as armed.
 */
export async function policyEffectivelyArmsSecurityAgents(policyId: string): Promise<boolean> {
  const [own] = await db
    .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, policyId), eq(configPolicyFeatureLinks.featureType, 'security_agents')))
    .limit(1);
  if (own) return securityAgentsEnabledVendorRequested(own.inlineSettings);

  const [policy] = await db
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return true;
  if (!policy.parentPolicyId) return false;

  const [parent] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return true;
  return parentPolicyArmsSecurityAgents(parent.id);
}

/**
 * True when the named parent policy's automation link holds an enabled
 * automation that runs a script or command or deploys software (#13622, Strix
 * round 2): a child inherits that link whole, so creating one is the input to
 * the create-with-parent and copy-under-parent gates. One level, for the reason
 * given on parentPolicyEnablesHpCmslCollection. The links are read as the
 * runtime reads them (listFeatureLinks assembles the decomposed automation
 * rows), not from the JSON mirror alone.
 */
export async function parentPolicyRunsDeviceActingAutomation(parentId: string): Promise<boolean> {
  const links = await listFeatureLinks(parentId);
  return links.some((link) => link.featureType === 'automation' && automationSettingsActOnDevices(link.inlineSettings));
}

/**
 * True when the automation link in effect on a policy (its own, else its
 * parent's, whole) holds an enabled device-acting automation (#13622). For
 * callers without a loaded policy aggregate (the AI assignment tool). FAILS
 * CLOSED like policyEffectivelyArmsOemUpdates: a policy or a parent that is set
 * but not visible to this context reads as running one.
 */
export async function policyEffectivelyRunsDeviceActingAutomation(policyId: string): Promise<boolean> {
  const own = (await listFeatureLinks(policyId)).filter((link) => link.featureType === 'automation');
  if (own.length > 0) return own.some((link) => automationSettingsActOnDevices(link.inlineSettings));

  const [policy] = await db
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return true;
  if (!policy.parentPolicyId) return false;

  const [parent] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return true;
  return parentPolicyRunsDeviceActingAutomation(parent.id);
}

/**
 * True when the named parent policy's own software_policy link names a software
 * policy whose executable allow/deny rules are in force: a child inherits that
 * link whole, so creating or copying one under the parent brings the rules into
 * force wherever the child is assigned. One level, for the reason given on
 * parentPolicyEnablesHpCmslCollection. A linked software policy this context
 * cannot resolve reads as in force (softwarePolicyExecutableRulesInForce fails
 * closed).
 */
export async function parentPolicyBringsExecutableRules(parentId: string): Promise<boolean> {
  const [row] = await db
    .select({ featurePolicyId: configPolicyFeatureLinks.featurePolicyId })
    .from(configPolicyFeatureLinks)
    .where(
      and(
        eq(configPolicyFeatureLinks.configPolicyId, parentId),
        eq(configPolicyFeatureLinks.featureType, 'software_policy')
      )
    )
    .limit(1);
  if (!row?.featurePolicyId) return false;
  return softwarePolicyExecutableRulesInForce(row.featurePolicyId);
}

export async function listEligibleParentPolicies(
  auth: AuthContext,
  sel: { ownerScope: 'organization'; orgId: string } | { ownerScope: 'partner' },
): Promise<{ id: string; name: string; ownerScope: 'organization' | 'partner' }[]> {
  const rootOnly = isNull(configurationPolicies.parentPolicyId);
  let where: SQL;

  if (sel.ownerScope === 'partner') {
    if (!auth.partnerId) return [];
    where = and(
      rootOnly,
      isNull(configurationPolicies.orgId),
      eq(configurationPolicies.partnerId, auth.partnerId),
    )!;
  } else {
    const [org] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, sel.orgId))
      .limit(1);
    const own = eq(configurationPolicies.orgId, sel.orgId);
    // Fail closed: an org row that is missing or RLS-invisible falls back to the
    // plain org filter rather than a bare `org_id IS NULL` (which would return
    // every partner's partner-wide policies platform-wide for a system caller).
    where = org?.partnerId
      ? and(
        rootOnly,
        or(own, and(isNull(configurationPolicies.orgId), eq(configurationPolicies.partnerId, org.partnerId))),
      )!
      : and(rootOnly, own)!;
  }

  // Only policies the caller may read are offered (W03a, spec Decision 2): an
  // org admin is offered the MSP-managed policies that apply to its
  // organization, a limited partner those that apply to one of its orgs.
  const readCond = policyReadCondition(auth);
  const rows = await db
    .select({
      id: configurationPolicies.id,
      name: configurationPolicies.name,
      orgId: configurationPolicies.orgId,
    })
    .from(configurationPolicies)
    .where(readCond ? and(where, readCond) : where)
    .orderBy(asc(configurationPolicies.name));

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    ownerScope: r.orgId === null ? ('partner' as const) : ('organization' as const),
  }));
}

export async function listConfigPolicies(
  auth: AuthContext,
  filters: {
    status?: string; search?: string; orgId?: string; appliesToOrgId?: string; notApplied?: boolean;
    /** Only policies with a link of their own for this feature; one that only inherits it is left out. */
    featureType?: ConfigFeatureType;
    /** Absent = the last change, newest first. */
    sort?: 'name' | 'status' | 'owner' | 'updatedAt';
    order?: 'asc' | 'desc';
  },
  pagination: { page: number; limit: number }
) {
  const conditions: SQL[] = [];
  const accessCond = policyReadCondition(auth);
  if (accessCond) conditions.push(accessCond);

  if (filters.orgId) {
    // Include the partner-wide policies (org_id NULL) that govern the filtered
    // org alongside its org-owned ones — a partner-wide policy applies to EVERY
    // org under its partner, so an org-filtered list that hid them would
    // misrepresent which policies actually apply (and the UI has no separate
    // surface for them). The NULL branch is scoped to THE FILTERED ORG'S OWN
    // partner, not merely the caller's visibility: for a system-scope caller
    // policyAccessCondition is no filter at all, and a bare `OR org_id IS NULL`
    // would return every partner's partner-wide policies platform-wide. If the
    // org row is missing (or RLS-invisible to the caller), fall back to the
    // plain org filter — fail-closed, never fail-open. (#1724 follow-up)
    const [orgRow] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, filters.orgId))
      .limit(1);
    const orgPartnerId = orgRow?.partnerId ?? null;
    conditions.push(
      orgPartnerId
        ? sql`(${configurationPolicies.orgId} = ${filters.orgId} OR (${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${orgPartnerId}))`
        : eq(configurationPolicies.orgId, filters.orgId)
    );
  }
  if (filters.appliesToOrgId) {
    // W03a: every policy this org owns (#12567), plus the MSP-managed ones
    // that apply to it, or that are inactive or archived and apply nowhere (Q3,
    // #16056). The org's partner is read in the caller's context, as the orgId
    // filter above reads it; a missing or invisible org fails closed
    // to that org's own policies.
    const [appliesOrg] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, filters.appliesToOrgId))
      .limit(1);
    conditions.push(appliesToOrgCondition(filters.appliesToOrgId, appliesOrg?.partnerId ?? null));
  }
  if (filters.notApplied) conditions.push(notAppliedCondition());
  if (filters.status) {
    conditions.push(eq(configurationPolicies.status, filters.status as 'active' | 'inactive' | 'archived'));
  }
  if (filters.search) {
    // Escape LIKE special characters to prevent pattern injection
    const escaped = filters.search.replace(/[%_\\]/g, '\\$&');
    conditions.push(sql`${configurationPolicies.name} ILIKE ${'%' + escaped + '%'}`);
  }
  if (filters.featureType) {
    conditions.push(sql`EXISTS (SELECT 1 FROM ${configPolicyFeatureLinks} WHERE ${configPolicyFeatureLinks.configPolicyId} = ${configurationPolicies.id} AND ${configPolicyFeatureLinks.featureType} = ${filters.featureType})`);
  }

  const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

  // The policies of the whole partner have no organization to sort by: they
  // stand together after all organizations, in both directions.
  const ownerGroup = filters.sort === 'owner' ? [asc(isNull(configurationPolicies.orgId))] : [];

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(configurationPolicies)
    .where(whereCondition);

  const total = Number(countResult[0]?.count ?? 0);
  const offset = (pagination.page - 1) * pagination.limit;

  const rows = await db
    .select({ ...getTableColumns(configurationPolicies), orgName: organizations.name })
    .from(configurationPolicies)
    .leftJoin(organizations, eq(configurationPolicies.orgId, organizations.id))
    .where(whereCondition)
    .orderBy(...ownerGroup, ...chosenOrder({
      name: textOrder(configurationPolicies.name),
      // The order of the enum: active, inactive, archived.
      status: configurationPolicies.status,
      owner: textOrder(organizations.name),
      updatedAt: configurationPolicies.updatedAt,
    }, filters), desc(configurationPolicies.updatedAt), desc(configurationPolicies.id))
    .limit(pagination.limit)
    .offset(offset);

  // Feature badges for the list page (#2950). ADDITIVE: every row gains a
  // `featureLinks` array; nothing existing changes shape. Deliberately NOT
  // listFeatureLinks() — the list only needs id + featureType, so this skips
  // assembleInlineSettings() and its per-link fan-out across the normalized
  // settings tables. One extra statement per page (never per row), keyed on
  // config_feature_links_policy_id_idx over at most `limit` (<= 100) ids.
  //
  // Tenancy: config_policy_feature_links' RLS policy is an EXISTS join back to
  // configuration_policies with the same dual-axis (org OR partner) test, so a
  // link is visible exactly when its parent policy row is. Restricting the read
  // to ids already returned by the access-filtered query above therefore adds no
  // new visibility, and no row can carry another tenant's links.
  const policyIds = rows.map((row) => row.id);
  const featureLinkRows = policyIds.length
    ? await db
        .select({
          id: configPolicyFeatureLinks.id,
          configPolicyId: configPolicyFeatureLinks.configPolicyId,
          featureType: configPolicyFeatureLinks.featureType,
        })
        .from(configPolicyFeatureLinks)
        .where(and(
          inArray(configPolicyFeatureLinks.configPolicyId, policyIds),
          notInArray(configPolicyFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
        ))
        .orderBy(asc(configPolicyFeatureLinks.featureType))
    : [];

  const linksByPolicyId = new Map<string, { id: string; featureType: string }[]>();
  for (const link of featureLinkRows) {
    const bucket = linksByPolicyId.get(link.configPolicyId);
    const entry = { id: link.id, featureType: link.featureType };
    if (bucket) bucket.push(entry);
    else linksByPolicyId.set(link.configPolicyId, [entry]);
  }

  // #9565: a partner-owned policy (org_id NULL) applies to every organization
  // only once it has a partner-level assignment; until then it applies to no
  // organization at all. The list's "Partner-wide" badge keys off this flag.
  // ADDITIVE and batched like the links read above: one statement per page,
  // issued only when the page holds a partner-owned row. Tenancy: the
  // assignment RLS policies are the same EXISTS join back to the parent
  // policy, so restricting to ids the access-filtered query already returned
  // adds no visibility.
  const partnerOwnedIds = rows.filter((row) => row.orgId === null).map((row) => row.id);
  const partnerWideAssignedIds = new Set<string>();
  if (partnerOwnedIds.length) {
    const partnerAssignmentRows = await db
      .select({ configPolicyId: configPolicyAssignments.configPolicyId })
      .from(configPolicyAssignments)
      .where(and(
        inArray(configPolicyAssignments.configPolicyId, partnerOwnedIds),
        eq(configPolicyAssignments.level, 'partner'),
      ));
    for (const assignment of partnerAssignmentRows) partnerWideAssignedIds.add(assignment.configPolicyId);
  }

  const data = rows.map((row) => ({
    ...row,
    featureLinks: linksByPolicyId.get(row.id) ?? [],
    hasPartnerWideAssignment: partnerWideAssignedIds.has(row.id),
  }));

  return { data, pagination: { page: pagination.page, limit: pagination.limit, total } };
}

export async function updateConfigPolicy(
  id: string,
  data: { name?: string; description?: string; status?: 'active' | 'inactive' | 'archived' },
  auth: AuthContext,
  executor: DbExecutor = db,
  options: PolicyInEffectOptions = {},
) {
  const conditions: SQL[] = [eq(configurationPolicies.id, id)];
  const accessCond = policyAccessCondition(auth);
  if (accessCond) conditions.push(accessCond);

  const [existing] = await executor.select().from(configurationPolicies).where(and(...conditions)).limit(1);
  if (!existing) return null;

  // Partner-wide policies are READABLE by any member of the partner but
  // administrable only with orgAccess='all' — same blast-radius rationale as
  // the create-time guard. Enforced here (not just in routes) so every caller,
  // including AI tool handlers, hits the same gate.
  if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
    throw new PartnerWideWriteDeniedError();
  }

  // Activating starts everything the policy carries on the devices it applies
  // to: code it runs needs the authority authoring that code needs.
  if (data.status === 'active' && existing.status !== 'active') {
    await assertConfigPolicyCodeInEffectAllowed(executor, id, options.codeAuthority);
  }
  // Moving a policy into or out of the active set changes which PAM settings
  // its devices follow, in either direction (configPolicyPamLink.ts).
  if (data.status !== undefined && (data.status === 'active') !== (existing.status === 'active')) {
    await assertPamInEffectChangeAuthorized(executor, id, options.codeAuthority);
  }
  // Deactivating hands its devices to the next policy in line: code that
  // policy runs starts running there (configPolicyCodeAuthoring.ts).
  if (data.status !== undefined && data.status !== 'active' && existing.status === 'active') {
    await assertCodeHandoffAllowed(executor, id, { scopes: 'all' }, options.codeAuthority);
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) updates.name = data.name;
  if (data.description !== undefined) updates.description = data.description;
  if (data.status !== undefined) updates.status = data.status;

  const [updated] = await executor
    .update(configurationPolicies)
    .set(updates)
    .where(and(...conditions))
    .returning();

  if (!updated) return null;
  // Only an active policy's rules are evaluated; alerts raised by a policy that
  // is no longer active close through the reconcile.
  if (data.status !== undefined && data.status !== existing.status) {
    scheduleComplianceAlertReconcile({ configPolicyId: id }, 'policy-status');
    // A switched-on/off policy carrying vendor updates changes its devices' winning link (#11242).
    scheduleOemPolicySideRefresh({ configPolicyId: id, onlyIfOemLinked: true }, 'policy-status');
    schedulePatchComplianceMarks({ kind: 'policy', configPolicyId: id, onlyIfPatchLinked: true });
    // Only an active config policy's Peripheral Control link governs devices
    // (#9619); a no-op when the policy carries no peripheral link.
    schedulePeripheralLinkReconcile({ configPolicyId: id, standalone: true }, 'policy-status');
  }
  return updated;
}

export async function deleteConfigPolicy(id: string, auth: AuthContext, options: PolicyInEffectOptions = {}) {
  const conditions: SQL[] = [eq(configurationPolicies.id, id)];
  const accessCond = policyAccessCondition(auth);
  if (accessCond) conditions.push(accessCond);

  // Pre-fetch to apply the partner-wide administration gate (see
  // updateConfigPolicy) before the destructive statement.
  const [existing] = await db
    .select({ orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .where(and(...conditions))
    .limit(1);
  if (!existing) return null;
  if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
    throw new PartnerWideWriteDeniedError();
  }

  // Deleting a baseline out from under its children would un-configure every one
  // of them, so the self-FK (NO ACTION) refuses it. Pre-check so the response can
  // NAME the blocking children instead of surfacing a bare 23503.
  const children = await db
    .select({ id: configurationPolicies.id, name: configurationPolicies.name })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.parentPolicyId, id));
  if (children.length > 0) throw new PolicyHasChildrenError(children);

  // Deleting a policy that carries PAM settings removes them from its devices
  // (the next policy's, or the organization's fallback, then decide).
  await assertPamInEffectChangeAuthorized(db, id, options.codeAuthority);
  // So does code the next policy in line runs (configPolicyCodeAuthoring.ts).
  await assertCodeHandoffAllowed(db, id, { scopes: 'all' }, options.codeAuthority);

  // The delete cascades the policy's links and assignments away, so the
  // devices its Peripheral Control link governed must be captured first (#9619).
  // Best effort: the periodic peripheral reconciliation sweep is the net.
  const peripheralScope = await capturePeripheralLinkDeleteScope(id).catch((error) => {
    console.error('[configurationPolicy] could not capture peripheral link scope before delete:', error);
    return null;
  });

  try {
    const [deleted] = await db
      .delete(configurationPolicies)
      .where(and(...conditions))
      .returning();
    // Scoped by the owner: the policy row is gone by the time the reconcile runs.
    const owner = existing.orgId !== null
      ? { orgId: existing.orgId }
      : existing.partnerId ? { partnerId: existing.partnerId } : null;
    if (deleted && owner) scheduleComplianceAlertReconcile(owner, 'policy-delete');
    if (deleted && owner) scheduleOemPolicySideRefresh(owner, 'policy-delete');
    if (deleted && owner) schedulePatchComplianceMarks({ kind: 'policy-owner', owner });
    if (deleted && peripheralScope) {
      schedulePeripheralLinkReconcile({ ...peripheralScope, standalone: true }, 'policy-delete');
    }
    return deleted ?? null;
  } catch (err) {
    // Lost the race: a child was created after the check above. The FK is the
    // real guard; report the same 409 (without the names, which we no longer
    // have a consistent read of).
    if (
      isPgForeignKeyViolationCode(pgErrorCode(err))
      && pgErrorConstraint(err) === 'configuration_policies_parent_policy_id_fkey'
    ) {
      throw new PolicyHasChildrenError([]);
    }
    throw err;
  }
}

// ============================================
// Decompose / Assemble — normalized per-feature tables
// ============================================

/**
 * Decompose inlineSettings JSONB into normalized per-feature table rows.
 * Should be called inside a transaction after the feature link row is inserted/updated.
 */
async function decomposeInlineSettings(
  linkId: string,
  featureType: ConfigFeatureType,
  settings: unknown,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0]
): Promise<void> {
  if (!settings || typeof settings !== 'object') return;

  const s = settings as Record<string, unknown>;

  switch (featureType) {
    case 'automation': {
      const items = Array.isArray(s.items) ? s.items : [];
      if (items.length > 0) {
        const VALID_ON_FAILURE = ['stop', 'continue', 'notify'] as const;
        type OnFailure = (typeof VALID_ON_FAILURE)[number];
        const values = items.map((item: Record<string, unknown>, idx: number) => ({
            featureLinkId: linkId,
            name: String(item.name ?? `Automation ${idx + 1}`),
            enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
            triggerType: String(item.triggerType ?? 'schedule'),
            cronExpression: typeof item.cronExpression === 'string' ? item.cronExpression : null,
            timezone: typeof item.timezone === 'string' && item.timezone.length > 0 ? item.timezone : 'UTC',
            eventType: typeof item.eventType === 'string' ? item.eventType : null,
            actions: item.actions ?? [],
            onFailure: (VALID_ON_FAILURE.includes(item.onFailure as OnFailure) ? item.onFailure : 'stop') as OnFailure,
            sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : idx,
            // Set by normalizeConfigPolicyAutomationSettings; absent, the column default mints one.
            ...(typeof item.itemKey === 'string' ? { itemKey: item.itemKey } : {}),
            ...(typeof item.quietPeriodMinutes === 'number' ? { quietPeriodMinutes: item.quietPeriodMinutes } : {}),
          }));
        // Each item's trigger list (normalizeConfigPolicyAutomationSettings
        // resolved it and its keys), one row per trigger, under the row just
        // inserted for the item.
        const triggerLists = items.map((item: Record<string, unknown>) => (
          Array.isArray(item.triggers) ? item.triggers as ConfigPolicyTrigger[] : []
        ));
        if (!triggerLists.some((list) => list.length > 0)) {
          await tx.insert(configPolicyAutomations).values(values);
        } else {
          const inserted = await tx.insert(configPolicyAutomations).values(values)
            .returning({ id: configPolicyAutomations.id, itemKey: configPolicyAutomations.itemKey });
          // By item key, not position: RETURNING promises no row order.
          const idByItemKey = new Map(inserted.map((row) => [row.itemKey, row.id]));
          const automationIdFor = (item: Record<string, unknown>) => {
            const id = typeof item.itemKey === 'string' ? idByItemKey.get(item.itemKey) : undefined;
            if (!id) throw new Error('automation trigger rows: an item with triggers has no inserted row for its key');
            return id;
          };
          const triggerRows = triggerLists.flatMap((list, idx) => list.map((trigger, sortOrder) => ({
            automationId: automationIdFor(items[idx] as Record<string, unknown>),
            featureLinkId: linkId,
            triggerKey: trigger.id,
            kind: trigger.kind,
            cronExpression: trigger.kind === 'schedule' ? trigger.cron : null,
            timezone: trigger.kind === 'schedule' ? trigger.timezone : null,
            eventType: trigger.kind === 'event' ? trigger.eventType : null,
            sortOrder,
          })));
          if (triggerRows.length > 0) await tx.insert(configPolicyAutomationTriggers).values(triggerRows);
        }
      }
      break;
    }

    case 'compliance': {
      const items = Array.isArray(s.items) ? s.items : [];
      if (items.length > 0) {
        const VALID_ENFORCEMENT = ['monitor', 'warn', 'enforce'] as const;
        type Enforcement = (typeof VALID_ENFORCEMENT)[number];
        await tx.insert(configPolicyComplianceRules).values(
          items.map((item: Record<string, unknown>, idx: number) => {
            // Extract remediationScriptId from per-rule remediation for backward compat
            let scriptId: string | null = null;
            if (typeof item.remediationScriptId === 'string') {
              scriptId = item.remediationScriptId;
            } else if (Array.isArray(item.rules)) {
              const firstScript = (item.rules as Record<string, unknown>[]).find(
                (r) => (r.remediation as Record<string, unknown>)?.type === 'script'
              );
              if (firstScript) {
                const rem = firstScript.remediation as Record<string, unknown>;
                if (typeof rem?.scriptId === 'string') scriptId = rem.scriptId;
              }
            }
            return {
              featureLinkId: linkId,
              name: complianceItemName(item, idx),
              rules: item.rules ?? {},
              enforcementLevel: (VALID_ENFORCEMENT.includes(item.enforcementLevel as Enforcement) ? item.enforcementLevel : 'monitor') as Enforcement,
              checkIntervalMinutes: typeof item.checkIntervalMinutes === 'number' ? item.checkIntervalMinutes : 60,
              remediationScriptId: scriptId,
              sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : idx,
            };
          })
        );
      }
      break;
    }

    case 'patch': {
      const parsed = normalizePatchInlineSettings(s);
      await tx.insert(configPolicyPatchSettings).values({
        featureLinkId: linkId,
        sources: parsed.sources,
        scheduleFrequency: parsed.scheduleFrequency,
        scheduleTime: parsed.scheduleTime,
        scheduleDayOfWeek: parsed.scheduleDayOfWeek,
        scheduleDayOfMonth: parsed.scheduleDayOfMonth,
        offlineBehavior: parsed.offlineBehavior,
        rebootPolicy: parsed.rebootPolicy,
        rebootDelayMinutes: parsed.rebootDelayMinutes,
        rebootAllowDeferral: parsed.rebootAllowDeferral,
        rebootMaxDeferrals: parsed.rebootMaxDeferrals,
        rebootDeferralMinutes: parsed.rebootDeferralMinutes,
        rebootPromptTitle: parsed.rebootPromptTitle,
        rebootPromptBody: parsed.rebootPromptBody,
        rebootPromptButton: parsed.rebootPromptButton,
        rebootSuspendBitLocker: parsed.rebootSuspendBitLocker,
        exclusiveWindowsUpdate: parsed.exclusiveWindowsUpdate,
      });
      break;
    }

    case 'maintenance': {
      // #6312: was a `typeof` coercion that substituted a default for any
      // wrong-typed field and passed any string/number straight through. The
      // schema is now the authority on both paths (route + this service-level
      // backstop, which is what the AI manage_policy_feature_link tool hits).
      const parsed = maintenanceInlineSettingsSchema.parse(s);
      await tx.insert(configPolicyMaintenanceSettings).values({
        featureLinkId: linkId,
        ...parsed,
      });
      break;
    }

    case 'event_log': {
      const parsed = eventLogInlineSettingsSchema.parse(s);
      await tx.insert(configPolicyEventLogSettings).values({
        featureLinkId: linkId,
        ...parsed,
      });
      break;
    }

    case 'hardware_monitoring': {
      const parsed = hardwareMonitoringInlineSettingsSchema.parse(s);
      await tx.insert(configPolicyHardwareMonitoringSettings).values({
        featureLinkId: linkId,
        ...parsed,
      });
      break;
    }

    case 'time_sync': {
      const parsed = timeSyncInlineSettingsSchema.parse(s);
      await tx.insert(configPolicyTimeSyncSettings).values({
        featureLinkId: linkId,
        enforceNtp: parsed.enforceNtp,
        ntpServers: parsed.ntpServers,
        pollIntervalMinutes: parsed.pollIntervalMinutes,
        timezoneExpected: parsed.timezone.expected,
        pinnedTimezone: parsed.timezone.pinnedTimezone,
        timezoneAutoFix: parsed.timezone.autoFix,
      });
      break;
    }

    case 'workload_inventory': {
      const parsed = workloadInventoryInlineSettingsSchema.parse(s);
      await tx.insert(configPolicyWorkloadInventorySettings).values({
        featureLinkId: linkId,
        ...parsed,
      });
      break;
    }

    case 'sensitive_data': {
      await tx.insert(configPolicySensitiveDataSettings).values({
        featureLinkId: linkId,
        detectionClasses: Array.isArray(s.detectionClasses) ? s.detectionClasses as string[] : ['credential'],
        includePaths: Array.isArray(s.includePaths) ? s.includePaths as string[] : [],
        excludePaths: Array.isArray(s.excludePaths) ? s.excludePaths as string[] : [],
        fileTypes: Array.isArray(s.fileTypes) ? s.fileTypes as string[] : [],
        maxFileSizeBytes: typeof s.maxFileSizeBytes === 'number' ? s.maxFileSizeBytes : 104857600,
        workers: typeof s.workers === 'number' ? s.workers : 4,
        timeoutSeconds: typeof s.timeoutSeconds === 'number' ? s.timeoutSeconds : 300,
        suppressPatternIds: Array.isArray(s.suppressPatternIds) ? s.suppressPatternIds as string[] : [],
        scheduleType: typeof s.scheduleType === 'string' ? s.scheduleType : 'manual',
        intervalMinutes: typeof s.intervalMinutes === 'number' ? s.intervalMinutes : null,
        cron: typeof s.cron === 'string' ? s.cron : null,
        timezone: typeof s.timezone === 'string' ? s.timezone : 'UTC',
      });
      break;
    }

    case 'backup': {
      // Settings mirror the parent policy's ownership axis (org XOR partner —
      // spec 2026-07-13; partner-wide backup links are supported since
      // profiles + org-default destinations replaced the old #1724 rejection).
      const [policyRow] = await tx
        .select({
          orgId: configurationPolicies.orgId,
          partnerId: configurationPolicies.partnerId,
          featurePolicyId: configPolicyFeatureLinks.featurePolicyId,
        })
        .from(configPolicyFeatureLinks)
        .innerJoin(configurationPolicies, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
        .where(eq(configPolicyFeatureLinks.id, linkId))
        .limit(1);
      if (!policyRow) throw new Error(`Cannot resolve ownership for feature link ${linkId}`);
      if (!policyRow.orgId && !policyRow.partnerId) {
        throw new Error('Configuration policy has no owning organization or partner');
      }

      // featurePolicyId is a backup_profiles id (preferred) or, on legacy
      // links, the org's backup_configs (destination) id.
      let backupProfileId: string | null = null;
      let legacyDestinationId: string | null = null;
      if (policyRow.featurePolicyId) {
        const [profile] = await tx
          .select({ id: backupProfiles.id })
          .from(backupProfiles)
          .where(eq(backupProfiles.id, policyRow.featurePolicyId))
          .limit(1);
        if (profile) {
          backupProfileId = profile.id;
        } else {
          legacyDestinationId = policyRow.featurePolicyId;
        }
      }

      const requestedDestination =
        typeof s.destinationConfigId === 'string' && s.destinationConfigId
          ? s.destinationConfigId
          : null;
      const destinationConfigId = requestedDestination ?? legacyDestinationId;
      if (destinationConfigId) {
        // NULL means "resolve the device org's default destination at job
        // time" — the only valid choice for partner-wide policies, whose
        // devices span orgs.
        if (!policyRow.orgId) {
          throw new Error('Partner-wide backup links resolve each organization\'s default destination; do not set a destination config');
        }
        // Destination must belong to the policy's own org: the FK proves
        // existence but not tenancy, and job dispatch writes to whatever
        // destination this row names.
        const [destination] = await tx
          .select({ id: backupConfigs.id })
          .from(backupConfigs)
          .where(and(eq(backupConfigs.id, destinationConfigId), eq(backupConfigs.orgId, policyRow.orgId)))
          .limit(1);
        if (!destination) {
          throw new BackupDestinationNotInOrgError();
        }
      }

      // #2473 backstop for file-mode exclusion globs.
      //
      // The HTTP routes validate inlineSettings with backupInlineSettingsSchema,
      // but the AI/MCP `manage_policy_feature_link` tool takes inlineSettings as
      // an unvalidated `z.record(z.string(), z.unknown())` and hands it straight
      // to addFeatureLink/updateFeatureLink. Both land here, so this is the last
      // chokepoint before a malformed glob is persisted and shipped to the
      // agent (which would silently ignore it and back the files up anyway).
      //
      // Scoped deliberately to `excludes`: re-parsing the whole blob with
      // backupInlineSettingsSchema would reject profile-linked links, whose
      // targets are legitimately empty because "what to protect" lives on the
      // linked profile.
      const rawTargets = (s.targets ?? {}) as Record<string, unknown>;
      let targets = rawTargets;
      if (rawTargets.excludes !== undefined) {
        const parsed = backupExcludePatternsSchema.safeParse(rawTargets.excludes);
        if (!parsed.success) {
          const detail = parsed.error.issues.map((i) => i.message).join('; ');
          throw new Error(`Invalid backup exclusion pattern: ${detail}`);
        }
        // Persist the stripped/validated list, not the raw one.
        targets = { ...rawTargets, excludes: parsed.data };
      }
      targets = withBackupStagingDir(s, targets);
      targets = withBackupSkipAppCaches(s, targets);

      // #6001: `paths` and `targets.paths` are BOTH written for a file-mode
      // custom selection (the Backup tab sends the same array in both fields),
      // and dispatch treats `targets` as authoritative, falling back to `paths`
      // only when `targets` carries none (jobs/backupWorker.ts,
      // prepareBackupDispatchTargets). Keep writing both. Writing ONLY `paths`
      // works but depends entirely on that fallback; writing only `targets`
      // breaks the read-back in this file's own getter, which prefers `paths`.
      await tx.insert(configPolicyBackupSettings).values({
        featureLinkId: linkId,
        orgId: policyRow.orgId,
        partnerId: policyRow.orgId ? null : policyRow.partnerId,
        schedule: (s.schedule ?? {}) as Record<string, unknown>,
        retention: (s.retention ?? {}) as Record<string, unknown>,
        paths: (Array.isArray(s.paths) ? s.paths : []) as unknown[],
        backupMode: (s.backupMode ?? 'file') as 'file' | 'hyperv' | 'mssql' | 'system_image',
        targets,
        backupProfileId,
        destinationConfigId,
      });
      break;
    }

    case 'remote_access': {
      // Pick out only the consent fields (#1694). The blob also carries the
      // capability fields (webrtcDesktop, ...) that have no normalized columns
      // — they live in the feature link's JSONB mirror, which the agent path
      // (resolveRemoteAccessForDevice) reads directly. They must not make this
      // parse throw (#2320).
      const parsed = remoteAccessConsentSettingsSchema.parse(s);
      await tx.insert(configPolicyRemoteAccessSettings).values({
        featureLinkId: linkId,
        sessionPromptMode: parsed.sessionPromptMode,
        consentUnavailableBehavior: parsed.consentUnavailableBehavior,
        notifyOnSessionEnd: parsed.notifyOnSessionEnd,
        showActiveIndicator: parsed.showActiveIndicator,
        technicianIdentityLevel: parsed.technicianIdentityLevel,
        allowUserEndSession: parsed.allowUserEndSession,
      });
      break;
    }

    case 'onedrive_helper': {
      const parsed = onedriveHelperInlineSettingsSchema.parse(s);
      // Look up orgId via feature link → policy join (same pattern as 'backup').
      const [policyRow] = await tx
        .select({ orgId: configurationPolicies.orgId })
        .from(configPolicyFeatureLinks)
        .innerJoin(configurationPolicies, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
        .where(eq(configPolicyFeatureLinks.id, linkId))
        .limit(1);
      if (!policyRow) throw new Error(`Cannot resolve orgId for feature link ${linkId}`);
      // Library mappings are per-tenant (each org has its own M365 tenant), so
      // onedrive_helper is org-scoped-only (ORG_SCOPED_ONLY_FEATURE_TYPES). The
      // route already 400s partner-wide links; this is the service-level backstop.
      if (!policyRow.orgId) {
        throw new Error('OneDrive Helper settings are not supported on partner-wide configuration policies');
      }
      const [settingsRow] = await tx.insert(configPolicyOnedriveSettings).values({
        featureLinkId: linkId,
        orgId: policyRow.orgId,
        silentAccountConfig: parsed.silentAccountConfig,
        filesOnDemand: parsed.filesOnDemand,
        kfmSilentOptIn: parsed.kfmSilentOptIn,
        kfmFolders: parsed.kfmFolders,
        kfmBlockOptOut: parsed.kfmBlockOptOut,
        tenantAssociationId: parsed.tenantAssociationId ?? null,
        restartOnChange: parsed.restartOnChange,
      }).returning();
      if (settingsRow && parsed.libraries.length > 0) {
        await tx.insert(configPolicyOnedriveLibraries).values(
          parsed.libraries.map((l, idx) => ({
            settingsId: settingsRow.id,
            orgId: policyRow.orgId!,
            libraryId: l.libraryId,
            displayName: l.displayName,
            siteUrl: l.siteUrl ?? null,
            siteId: l.siteId ?? null,
            webId: l.webId ?? null,
            listId: l.listId ?? null,
            targetingMode: l.targetingMode,
            groupId: l.groupId ?? null,
            groupName: l.groupName ?? null,
            hiveScope: l.hiveScope,
            sortOrder: idx,
            enabled: l.enabled,
          }))
        );
      }
      break;
    }

    case 'monitors': {
      const parsed = monitorsInlineSettingsSchema.parse(s);
      if (parsed.items.length > 0) {
        await tx.insert(configPolicyMonitors).values(
          parsed.items.map((item, idx) => ({
            featureLinkId: linkId,
            monitorId: item.monitorId,
            enabled: item.enabled,
            overrides: item.overrides ?? null,
            sortOrder: item.sortOrder ?? idx,
          }))
        );
      }
      // Upsert preserves the settings id and its retired watch history after
      // 2026-10-31-110000-legacy-alerting-retirement-sweep.sql re-keys ownership.
      // Attachment edits must neither create an interval override nor reset an
      // existing (including migration-re-keyed) interval.
      if (parsed.checkIntervalSeconds !== undefined) {
        await tx.insert(configPolicyMonitoringSettings)
          .values({ featureLinkId: linkId, checkIntervalSeconds: parsed.checkIntervalSeconds })
          .onConflictDoUpdate({
            target: configPolicyMonitoringSettings.featureLinkId,
            set: { checkIntervalSeconds: parsed.checkIntervalSeconds, updatedAt: new Date() },
          });
      }
      break;
    }

    case 'warranty':
    case 'helper':
    case 'pam':
    case 'vulnerability':
    case 'device_lifecycle':
    case 'system_protection':
    case 'containment':
    case 'oem_updates':
    case 'wake_on_lan':
    case 'security_agents':
      // Pure JSONB — no normalized table needed
      break;

    default:
      // security — no normalized tables yet
      break;
  }
}

/**
 * Run the schema parses `decomposeInlineSettings` would run, WITHOUT writing.
 *
 * updateFeatureLink replaces normalized rows with delete-then-decompose, and
 * decompose is where the per-feature schema is enforced — so on an invalid
 * payload the delete had already run by the time the parse threw. The
 * transaction rolls that back, but only as long as every caller stays inside
 * one; asserting up front makes "validation precedes deletion" a property of
 * the service rather than of its callers, and turns a torn-state bug into a
 * plain ZodError before any row is touched.
 *
 * Mirrors exactly the `case` arms of decomposeInlineSettings that call `.parse`
 * — the others build their rows defensively from `unknown` and cannot throw —
 * plus the compliance rule set name rules decompose cannot enforce by itself:
 * names are unique within the link (DuplicateComplianceItemNameError) and fit
 * the 200-character state columns (ComplianceItemNameTooLongError), and no
 * registry_check names a path the agent never collects
 * (ComplianceRegistryPathNotCollectedError).
 */
function assertDecomposableInlineSettings(featureType: ConfigFeatureType, settings: unknown): void {
  // Same early-out as decomposeInlineSettings: nothing to decompose, nothing to check.
  if (!settings || typeof settings !== 'object') return;
  switch (featureType) {
    case 'event_log':
      eventLogInlineSettingsSchema.parse(settings);
      break;
    case 'hardware_monitoring':
      hardwareMonitoringInlineSettingsSchema.parse(settings);
      break;
    case 'time_sync':
      timeSyncInlineSettingsSchema.parse(settings);
      break;
    case 'workload_inventory':
      workloadInventoryInlineSettingsSchema.parse(settings);
      break;
    case 'maintenance':
      maintenanceInlineSettingsSchema.parse(settings);
      break;
    case 'remote_access':
      remoteAccessConsentSettingsSchema.parse(settings);
      break;
    case 'onedrive_helper':
      onedriveHelperInlineSettingsSchema.parse(settings);
      break;
    case 'monitors':
      monitorsInlineSettingsSchema.parse(settings);
      break;
    case 'compliance':
      assertValidComplianceItemNames(settings);
      break;
    default:
      break;
  }
}

/**
 * Delete existing normalized rows for a feature link.
 * Used before re-decomposing on update.
 */
async function deleteNormalizedRows(
  linkId: string,
  featureType: ConfigFeatureType,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0]
): Promise<void> {
  switch (featureType) {
    case 'automation':
      await tx.delete(configPolicyAutomations).where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNull(configPolicyAutomations.retiredAt)));
      break;
    case 'compliance':
      await tx.delete(configPolicyComplianceRules).where(eq(configPolicyComplianceRules.featureLinkId, linkId));
      break;
    case 'patch':
      await tx.delete(configPolicyPatchSettings).where(eq(configPolicyPatchSettings.featureLinkId, linkId));
      break;
    case 'maintenance':
      await tx.delete(configPolicyMaintenanceSettings).where(eq(configPolicyMaintenanceSettings.featureLinkId, linkId));
      break;
    case 'event_log':
      await tx.delete(configPolicyEventLogSettings).where(eq(configPolicyEventLogSettings.featureLinkId, linkId));
      break;
    case 'hardware_monitoring':
      await tx.delete(configPolicyHardwareMonitoringSettings).where(eq(configPolicyHardwareMonitoringSettings.featureLinkId, linkId));
      break;
    case 'time_sync':
      await tx.delete(configPolicyTimeSyncSettings).where(eq(configPolicyTimeSyncSettings.featureLinkId, linkId));
      break;
    case 'workload_inventory':
      await tx.delete(configPolicyWorkloadInventorySettings).where(eq(configPolicyWorkloadInventorySettings.featureLinkId, linkId));
      break;
    case 'sensitive_data':
      await tx.delete(configPolicySensitiveDataSettings).where(eq(configPolicySensitiveDataSettings.featureLinkId, linkId));
      break;
    case 'backup':
      await tx.delete(configPolicyBackupSettings).where(eq(configPolicyBackupSettings.featureLinkId, linkId));
      break;
    case 'remote_access':
      await tx.delete(configPolicyRemoteAccessSettings).where(eq(configPolicyRemoteAccessSettings.featureLinkId, linkId));
      break;
    case 'onedrive_helper': {
      // Libraries cascade-delete from settings, so just delete settings
      await tx.delete(configPolicyOnedriveSettings).where(eq(configPolicyOnedriveSettings.featureLinkId, linkId));
      break;
    }
    case 'monitors':
      // Replace attachments only; decompose upserts settings, preserving retired watches.
      await tx.delete(configPolicyMonitors).where(eq(configPolicyMonitors.featureLinkId, linkId));
      break;
    case 'warranty':
    case 'helper':
    case 'pam':
    case 'vulnerability':
    case 'device_lifecycle':
    case 'system_protection':
    case 'containment':
    case 'oem_updates':
    case 'wake_on_lan':
    case 'security_agents':
      // Pure JSONB — no normalized table to delete
      break;
    default:
      break;
  }
}

/**
 * Hyper-V staging location (#13125 W03). The inline field is top-level
 * (`stagingDir`, on both backup inline-settings shapes) and is stored as
 * `targets.stagingDir`, where the resolver and the worker read it. Any raw
 * `targets.stagingDir` is dropped: the top-level field is the only input, so
 * an AI/MCP caller hand-building `targets` cannot persist an unvalidated path.
 * Validated here as well as in the route schema because the AI/MCP
 * `manage_policy_feature_link` tool reaches decomposeInlineSettings with
 * inlineSettings unvalidated. Absent or empty clears it.
 */
function withBackupStagingDir(
  s: Record<string, unknown>,
  targets: Record<string, unknown>,
): Record<string, unknown> {
  const { stagingDir: _raw, ...rest } = targets;
  if (s.stagingDir === undefined || s.stagingDir === null) return rest;
  const parsed = hypervStagingDirSchema.safeParse(s.stagingDir);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => i.message).join('; ');
    throw new Error(`Invalid backup staging location: ${detail}`);
  }
  return parsed.data === undefined ? rest : { ...rest, stagingDir: parsed.data };
}

/**
 * "Skip application caches" (#14580). Like `stagingDir`, the inline field is
 * top-level (`skipAppCaches`, on both backup inline-settings shapes, so a
 * profile-linked link carries it too) and is stored as `targets.skipAppCaches`,
 * where the resolver and the dispatch worker read it. Absent means on.
 *
 * The top-level value wins. When it is absent, a boolean already in `targets`
 * is kept, so an AI/MCP caller that hand-builds `targets` is honoured rather
 * than silently turned back on; anything else there is dropped. Validated here
 * as well as in the route schema because the AI/MCP
 * `manage_policy_feature_link` tool reaches decomposeInlineSettings with
 * inlineSettings unvalidated.
 */
function withBackupSkipAppCaches(
  s: Record<string, unknown>,
  targets: Record<string, unknown>,
): Record<string, unknown> {
  const { skipAppCaches: raw, ...rest } = targets;
  if (s.skipAppCaches === undefined || s.skipAppCaches === null) {
    return typeof raw === 'boolean' ? { ...rest, skipAppCaches: raw } : rest;
  }
  if (typeof s.skipAppCaches !== 'boolean') {
    throw new Error('Invalid backup setting: skipAppCaches must be true or false');
  }
  return { ...rest, skipAppCaches: s.skipAppCaches };
}

/**
 * Assemble inlineSettings from normalized per-feature table rows.
 * Returns the reconstructed settings object, or null if the feature type has
 * no normalized table. Most normalized-table feature types also return null
 * when no rows exist, so the caller falls back to the link's JSONB mirror —
 * `monitors` is the one exception (#6493): it always returns its assembled
 * result, even when empty, since config_policy_monitors is the sole source
 * of truth for attachments and a monitor-delete cascade can legitimately
 * empty it out from under a link without the mirror ever being told.
 */
async function assembleInlineSettings(
  featureType: ConfigFeatureType,
  linkId: string,
  executor: DbExecutor
): Promise<unknown | null> {
  switch (featureType) {
    case 'automation': {
      const rows = await executor
        .select()
        .from(configPolicyAutomations)
        .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNull(configPolicyAutomations.retiredAt)))
        .orderBy(asc(configPolicyAutomations.sortOrder));
      if (rows.length === 0) {
        const [retired] = await executor.select({ id: configPolicyAutomations.id })
          .from(configPolicyAutomations)
          .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNotNull(configPolicyAutomations.retiredAt)))
          .limit(1);
        // Retired history makes an empty live set authoritative; links awaiting
        // normalization must still fall back to their pre-backfill JSON mirror.
        return retired ? { items: [] } : null;
      }
      const triggerRows = await executor
        .select({
          automationId: configPolicyAutomationTriggers.automationId,
          triggerKey: configPolicyAutomationTriggers.triggerKey,
          kind: configPolicyAutomationTriggers.kind,
          cronExpression: configPolicyAutomationTriggers.cronExpression,
          timezone: configPolicyAutomationTriggers.timezone,
          eventType: configPolicyAutomationTriggers.eventType,
          sortOrder: configPolicyAutomationTriggers.sortOrder,
        })
        .from(configPolicyAutomationTriggers)
        .where(inArray(configPolicyAutomationTriggers.automationId, rows.map((r) => r.id)));
      const triggersByAutomation = new Map<string, StoredTriggerRow[]>();
      for (const row of triggerRows) {
        const list = triggersByAutomation.get(row.automationId) ?? [];
        list.push(row);
        triggersByAutomation.set(row.automationId, list);
      }
      return {
        items: rows.map((r) => ({
          name: r.name,
          enabled: r.enabled,
          triggerType: r.triggerType,
          cronExpression: r.cronExpression,
          timezone: r.timezone,
          eventType: r.eventType,
          actions: r.actions,
          onFailure: r.onFailure,
          sortOrder: r.sortOrder,
          itemKey: r.itemKey,
          quietPeriodMinutes: r.quietPeriodMinutes,
          // Its trigger rows, else its legacy single trigger (a row an older
          // replica re-inserted carries none).
          triggers: readItemTriggers(triggersByAutomation.get(r.id) ?? [], r, r.itemKey),
        })),
      };
    }

    case 'compliance': {
      const rows = await executor
        .select()
        .from(configPolicyComplianceRules)
        .where(eq(configPolicyComplianceRules.featureLinkId, linkId))
        .orderBy(asc(configPolicyComplianceRules.sortOrder));
      if (rows.length === 0) return null;
      return {
        items: rows.map((r) => ({
          name: r.name,
          rules: r.rules,
          enforcementLevel: r.enforcementLevel,
          checkIntervalMinutes: r.checkIntervalMinutes,
          remediationScriptId: r.remediationScriptId,
          sortOrder: r.sortOrder,
        })),
      };
    }

    case 'patch': {
      const [row] = await executor
        .select()
        .from(configPolicyPatchSettings)
        .where(eq(configPolicyPatchSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      // Every patch setting has a column here. Auto-approval and per-app
      // block/pin rules belong to the Update Ring (#8188), not the policy.
      return {
        sources: row.sources,
        scheduleFrequency: row.scheduleFrequency,
        scheduleTime: row.scheduleTime,
        scheduleDayOfWeek: row.scheduleDayOfWeek,
        scheduleDayOfMonth: row.scheduleDayOfMonth,
        offlineBehavior: row.offlineBehavior,
        rebootPolicy: row.rebootPolicy,
        rebootDelayMinutes: row.rebootDelayMinutes,
        rebootAllowDeferral: row.rebootAllowDeferral,
        rebootMaxDeferrals: row.rebootMaxDeferrals,
        rebootDeferralMinutes: row.rebootDeferralMinutes,
        rebootPromptTitle: row.rebootPromptTitle,
        rebootPromptBody: row.rebootPromptBody,
        rebootPromptButton: row.rebootPromptButton,
        rebootSuspendBitLocker: row.rebootSuspendBitLocker,
        exclusiveWindowsUpdate: row.exclusiveWindowsUpdate,
      };
    }

    case 'maintenance': {
      const [row] = await executor
        .select()
        .from(configPolicyMaintenanceSettings)
        .where(eq(configPolicyMaintenanceSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      return {
        recurrence: row.recurrence,
        durationHours: row.durationHours,
        timezone: row.timezone,
        windowStart: row.windowStart,
        dayOfWeek: row.dayOfWeek,
        dayOfMonth: row.dayOfMonth,
        suppressAlerts: row.suppressAlerts,
        suppressPatching: row.suppressPatching,
        suppressAutomations: row.suppressAutomations,
        suppressScripts: row.suppressScripts,
        rebootIfPending: row.rebootIfPending,
        notifyBeforeMinutes: row.notifyBeforeMinutes,
        notifyOnStart: row.notifyOnStart,
        notifyOnEnd: row.notifyOnEnd,
      };
    }

    case 'event_log': {
      const [row] = await executor
        .select()
        .from(configPolicyEventLogSettings)
        .where(eq(configPolicyEventLogSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      return {
        retentionDays: row.retentionDays,
        maxEventsPerCycle: row.maxEventsPerCycle,
        collectCategories: row.collectCategories,
        minimumLevel: row.minimumLevel,
        collectionIntervalMinutes: row.collectionIntervalMinutes,
        applicationProviders: row.applicationProviders ?? [],
        rateLimitPerHour: row.rateLimitPerHour,
      };
    }

    case 'hardware_monitoring': {
      const [row] = await executor
        .select()
        .from(configPolicyHardwareMonitoringSettings)
        .where(eq(configPolicyHardwareMonitoringSettings.featureLinkId, linkId))
        .limit(1);
      return row
        ? {
            enabled: row.enabled,
            pollIntervalMinutes: row.pollIntervalMinutes,
            diskHealthIntervalMinutes: row.diskHealthIntervalMinutes,
          }
        : null;
    }

    case 'time_sync': {
      const [row] = await executor
        .select()
        .from(configPolicyTimeSyncSettings)
        .where(eq(configPolicyTimeSyncSettings.featureLinkId, linkId))
        .limit(1);
      return row
        ? timeSyncInlineSettingsSchema.parse({
            enforceNtp: row.enforceNtp,
            ntpServers: row.ntpServers,
            pollIntervalMinutes: row.pollIntervalMinutes,
            timezone: {
              expected: row.timezoneExpected,
              pinnedTimezone: row.pinnedTimezone,
              autoFix: row.timezoneAutoFix,
            },
          })
        : null;
    }

    case 'workload_inventory': {
      const [row] = await executor
        .select()
        .from(configPolicyWorkloadInventorySettings)
        .where(eq(configPolicyWorkloadInventorySettings.featureLinkId, linkId))
        .limit(1);
      return row
        ? workloadInventoryInlineSettingsSchema.parse({
            enabled: row.enabled,
            dockerEnabled: row.dockerEnabled,
            podmanEnabled: row.podmanEnabled,
            hypervEnabled: row.hypervEnabled,
            proxmoxEnabled: row.proxmoxEnabled,
            intervalMinutes: row.intervalMinutes,
          })
        : null;
    }

    case 'sensitive_data': {
      const [row] = await executor
        .select()
        .from(configPolicySensitiveDataSettings)
        .where(eq(configPolicySensitiveDataSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      return {
        detectionClasses: row.detectionClasses,
        includePaths: row.includePaths,
        excludePaths: row.excludePaths,
        fileTypes: row.fileTypes,
        maxFileSizeBytes: row.maxFileSizeBytes,
        workers: row.workers,
        timeoutSeconds: row.timeoutSeconds,
        suppressPatternIds: row.suppressPatternIds,
        scheduleType: row.scheduleType,
        intervalMinutes: row.intervalMinutes,
        cron: row.cron,
        timezone: row.timezone,
      };
    }

    case 'backup': {
      const [row] = await executor
        .select()
        .from(configPolicyBackupSettings)
        .where(eq(configPolicyBackupSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      // The staging location (#13125 W03) and "Skip application caches"
      // (#14580) are stored in targets and edited as top-level fields: lift
      // them back out for the form.
      const { stagingDir, skipAppCaches, ...targets } = (row.targets ?? {}) as Record<string, unknown>;
      return {
        schedule: row.schedule,
        retention: row.retention,
        paths: row.paths,
        backupMode: row.backupMode,
        targets,
        ...(typeof stagingDir === 'string' ? { stagingDir } : {}),
        ...(typeof skipAppCaches === 'boolean' ? { skipAppCaches } : {}),
        ...(row.backupProfileId ? { backupProfileId: row.backupProfileId } : {}),
        ...(row.destinationConfigId ? { destinationConfigId: row.destinationConfigId } : {}),
      };
    }

    case 'remote_access': {
      const [row] = await executor
        .select()
        .from(configPolicyRemoteAccessSettings)
        .where(eq(configPolicyRemoteAccessSettings.featureLinkId, linkId))
        .limit(1);
      if (!row) return null;
      return {
        sessionPromptMode: row.sessionPromptMode,
        consentUnavailableBehavior: row.consentUnavailableBehavior,
        notifyOnSessionEnd: row.notifyOnSessionEnd,
        showActiveIndicator: row.showActiveIndicator,
        technicianIdentityLevel: row.technicianIdentityLevel,
        allowUserEndSession: row.allowUserEndSession,
      };
    }

    case 'monitors': {
      const rows = await executor
        .select()
        .from(configPolicyMonitors)
        .where(eq(configPolicyMonitors.featureLinkId, linkId))
        .orderBy(asc(configPolicyMonitors.sortOrder));
      // `inheritance` (W05c1) is not a per-attachment fact, so it has no
      // normalized column: it lives on the link's JSON and is re-attached here
      // so the read path never drops it once attachments exist.
      const [link] = await executor
        .select({ inlineSettings: configPolicyFeatureLinks.inlineSettings })
        .from(configPolicyFeatureLinks)
        .where(eq(configPolicyFeatureLinks.id, linkId))
        .limit(1);
      const inheritance = monitorsInheritanceSchema.catch('cumulative').parse(
        (link?.inlineSettings as { inheritance?: unknown } | null)?.inheritance,
      );
      const [settingsRow] = await executor
        .select({ checkIntervalSeconds: configPolicyMonitoringSettings.checkIntervalSeconds })
        .from(configPolicyMonitoringSettings)
        .where(eq(configPolicyMonitoringSettings.featureLinkId, linkId))
        .limit(1);
      // Deliberately never falls back to `link.inlineSettings` here, even when
      // `rows` is empty: config_policy_monitors is the sole source of truth for
      // attachments (see addFeatureLink's "runtime must read normalized
      // settings" comment), and every write path (decompose/deleteNormalizedRows)
      // keeps it in sync. The one path that does NOT go through this service is
      // monitor_id's ON DELETE CASCADE (monitorDefinitions.ts) firing when a
      // monitor itself is deleted — that legitimately empties `rows` out from
      // under a feature link without ever touching the link's stale JSONB
      // mirror. Returning null here previously made listFeatureLinks fall back
      // to that mirror, which still named the deleted monitor by id — the
      // policy Monitors tab then rendered a bare-UUID row for a monitor that no
      // longer existed (#6493). Always returning the assembled (possibly empty)
      // result keeps the tab's item list truthful to what's actually attached.
      return {
        items: rows.map((r) => ({
          monitorId: r.monitorId,
          enabled: r.enabled,
          overrides: r.overrides,
          sortOrder: r.sortOrder,
        })),
        inheritance,
        ...(settingsRow ? { checkIntervalSeconds: settingsRow.checkIntervalSeconds } : {}),
      };
    }

    case 'warranty':
    case 'helper':
    case 'pam':
    case 'vulnerability':
    case 'device_lifecycle':
    case 'system_protection':
    case 'containment':
    case 'oem_updates':
    case 'wake_on_lan':
    case 'security_agents':
      // Pure JSONB — settings stored directly on feature link
      return null;

    default:
      return null;
  }
}

// ============================================
// Feature Links
// ============================================

const AUTOMATION_ITEM_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A link's live item before a save rewrites it: its key and name, and its trigger state when read. */
type LiveAutomationItem = { itemKey: string; name: string } & Partial<Omit<LiveItemTriggers, 'itemKey'>>;

/**
 * The link's live items with their trigger state: each item row joined to its
 * trigger rows (none: the item reads as its legacy single trigger).
 */
async function readLiveAutomationItems(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  linkId: string,
): Promise<LiveAutomationItem[]> {
  const rows = await tx
    .select({
      itemKey: configPolicyAutomations.itemKey,
      name: configPolicyAutomations.name,
      enabled: configPolicyAutomations.enabled,
      triggerType: configPolicyAutomations.triggerType,
      cronExpression: configPolicyAutomations.cronExpression,
      timezone: configPolicyAutomations.timezone,
      eventType: configPolicyAutomations.eventType,
      quietPeriodMinutes: configPolicyAutomations.quietPeriodMinutes,
      triggerKey: configPolicyAutomationTriggers.triggerKey,
      triggerKind: configPolicyAutomationTriggers.kind,
      triggerCron: configPolicyAutomationTriggers.cronExpression,
      triggerTimezone: configPolicyAutomationTriggers.timezone,
      triggerEventType: configPolicyAutomationTriggers.eventType,
      triggerSortOrder: configPolicyAutomationTriggers.sortOrder,
    })
    .from(configPolicyAutomations)
    .leftJoin(configPolicyAutomationTriggers, eq(configPolicyAutomationTriggers.automationId, configPolicyAutomations.id))
    .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNull(configPolicyAutomations.retiredAt)));
  const byKey = new Map<string, { row: (typeof rows)[number]; triggers: StoredTriggerRow[] }>();
  for (const row of rows) {
    const entry = byKey.get(row.itemKey) ?? { row, triggers: [] };
    if (row.triggerKey && row.triggerKind) {
      entry.triggers.push({
        triggerKey: row.triggerKey,
        kind: row.triggerKind,
        cronExpression: row.triggerCron,
        timezone: row.triggerTimezone,
        eventType: row.triggerEventType,
        sortOrder: row.triggerSortOrder ?? 0,
      });
    }
    byKey.set(row.itemKey, entry);
  }
  return [...byKey.values()].map(({ row, triggers }) => {
    const legacy = {
      triggerType: row.triggerType,
      cronExpression: row.cronExpression,
      timezone: row.timezone,
      eventType: row.eventType,
    };
    return {
      itemKey: row.itemKey,
      name: row.name,
      enabled: row.enabled,
      legacy,
      triggers: readItemTriggers(triggers, legacy, row.itemKey),
      quietPeriodMinutes: row.quietPeriodMinutes,
    };
  });
}

/**
 * The single normalizer both save paths run; its output is the JSON mirror and
 * the decompose input, so mirror and rows carry the same `itemKey`. A save
 * deletes and re-inserts the live rows, and the key is what identifies an item
 * across saves (run history, triggers). A well-formed key the caller sent is
 * kept (lower-cased, as Postgres prints it); a missing or malformed one, and the
 * second and later use of one key in a save, get a fresh key. `freshKeys` mints
 * a key for every item: a new link's items (a create, a copy into another
 * policy, a child's override of its parent) have no history of their own.
 *
 * `liveItems` (an update) are the link's live rows before the rewrite: a sent
 * key is kept only when it is one of theirs, so a key copied from another item
 * cannot merge that item's run history into this one; and an item sent with no
 * usable key takes the key of the live item with the same name when that name
 * is unique on both sides (a caller that rebuilds items by name keeps history).
 */
async function normalizeConfigPolicyAutomationSettings(
  settings: unknown,
  options: { freshKeys?: boolean; liveItems?: ReadonlyArray<LiveAutomationItem> } = {},
): Promise<{
  settings: Record<string, unknown>;
  actions: AutomationAction[];
}> {
  const { normalizeAutomationActions } = await import('./automationRuntime');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return { settings: { items: [] }, actions: [] };
  }
  const source = settings as Record<string, unknown>;
  const sourceItems = Array.isArray(source.items) ? source.items : [];
  const actions: AutomationAction[] = [];
  const rows = sourceItems.map((item) => (
    item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
  ));
  const names = rows.map(automationItemName);

  // The key each item keeps: with the live rows at hand, the one of the live
  // item it is; without them, a well-formed key the caller sent, once each.
  const usedKeys = new Set<string>();
  const keys: Array<string | null> = options.freshKeys
    ? rows.map(() => null)
    : options.liveItems
      ? matchLiveAutomationItems(rows.map((row, index) => ({ itemKey: row.itemKey, name: names[index]! })), options.liveItems)
      : rows.map((row) => {
        const sent = typeof row.itemKey === 'string' ? row.itemKey.toLowerCase() : null;
        if (!sent || !AUTOMATION_ITEM_KEY_PATTERN.test(sent) || usedKeys.has(sent)) return null;
        usedKeys.add(sent);
        return sent;
      });
  const liveTriggersByKey = new Map<string, LiveItemTriggers>();
  for (const live of options.liveItems ?? []) {
    if (live.legacy) {
      liveTriggersByKey.set(live.itemKey, {
        itemKey: live.itemKey,
        enabled: live.enabled,
        legacy: live.legacy,
        triggers: live.triggers ?? [],
        quietPeriodMinutes: live.quietPeriodMinutes ?? QUIET_PERIOD_MINUTES.default,
      });
    }
  }
  const items = rows.map((row, index) => {
    const normalizedActions = normalizeAutomationActions(row.actions ?? []);
    actions.push(...normalizedActions);
    const itemKey = keys[index] ?? randomUUID();
    // The item's trigger list and its keys, judged against the live item that
    // has the same key (none for a new link or a new item).
    const live = options.freshKeys ? undefined : liveTriggersByKey.get(itemKey);
    const resolved = resolveItemTriggers(row, live, { label: `"${names[index]!}"` });
    return {
      ...row,
      ...(resolved.legacy ?? {}),
      name: names[index]!,
      actions: normalizedActions,
      itemKey,
      triggers: resolved.triggers,
      quietPeriodMinutes: resolved.quietPeriodMinutes,
    };
  });
  return { settings: { ...source, items }, actions };
}

async function authorizeConfigPolicyAutomationSettings(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  configPolicyId: string,
  actions: readonly AutomationAction[],
): Promise<void> {
  const [policy] = await tx
    .select({ orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) throw new Error('Configuration policy not found');
  const { resolveAutomationReferencesForOwner } = await import('./automationRuntime');
  await resolveAutomationReferencesForOwner(tx, policy, actions);
}

/**
 * A backup feature link names a destination that is not owned by the policy's
 * own org. Its own class so the feature-link routes can answer 400 instead of
 * letting a bare Error reach the global onError handler as a 500. The message
 * is deliberately identical for "missing" and "other org's" (no existence
 * oracle).
 */
export class BackupDestinationNotInOrgError extends Error {
  readonly code = 'backup_destination_not_in_org' as const;

  constructor() {
    super('Backup destination not found in this organization');
    this.name = 'BackupDestinationNotInOrgError';
  }
}

/**
 * Raised when a caller asks to enable HP CMSL warranty collection but cannot
 * record an acceptance of HP's licence (#5511 W02, contract D3).
 *
 * Its own class, mirroring AutomationReferenceAuthorizationError, so the HTTP
 * routes and the AI tool can map it to a 400 with a useful message instead of
 * letting a bare Error reach the global onError handler as a 500.
 */
export class WarrantyConsentError extends Error {
  readonly code = 'warranty_hp_cmsl_consent_required' as const;

  constructor(message: string) {
    super(message);
    this.name = 'WarrantyConsentError';
  }
}

/**
 * Two compliance rule sets in one feature link with the same name. A rule set
 * is identified by (feature link, name) across saves — the evaluator's
 * automation_policy_compliance row, the due check and the compliance alert all
 * key on it — so two of them would share one state row and one alert and
 * overwrite each other's result. The HTTP routes refuse this up front with a
 * 400 (DUPLICATE_COMPLIANCE_RULE_SET_NAME); this is the backstop for every
 * other caller.
 */
export class DuplicateComplianceItemNameError extends Error {
  readonly code = 'DUPLICATE_COMPLIANCE_RULE_SET_NAME' as const;

  constructor(readonly names: string[]) {
    super(duplicateComplianceItemNameMessage(names[0] ?? ''));
    this.name = 'DuplicateComplianceItemNameError';
  }
}

/**
 * A compliance rule set name longer than the 200-character config_item_name
 * columns it is copied into (compliance state, alerts, automation runs). The
 * HTTP routes refuse this with a 400 (COMPLIANCE_RULE_SET_NAME_TOO_LONG); this
 * is the backstop for every other caller.
 */
export class ComplianceItemNameTooLongError extends Error {
  readonly code = 'COMPLIANCE_RULE_SET_NAME_TOO_LONG' as const;

  constructor(readonly names: string[]) {
    super(overlongComplianceItemNameMessage(names[0] ?? ''));
    this.name = 'ComplianceItemNameTooLongError';
  }
}

/**
 * #11976: a registry_check rule on a path the agent never collects
 * (policyProbeSafety.uncollectableComplianceRegistryPaths) would report
 * "Registry value not found" on every evaluation. The HTTP routes refuse this
 * with a 400 (COMPLIANCE_REGISTRY_PATH_NOT_COLLECTED) and the AI tool with a
 * readable error; this is the backstop for every other caller.
 */
export class ComplianceRegistryPathNotCollectedError extends Error {
  readonly code = 'COMPLIANCE_REGISTRY_PATH_NOT_COLLECTED' as const;

  constructor(readonly paths: string[]) {
    super(uncollectableComplianceRegistryPathMessage(paths[0] ?? ''));
    this.name = 'ComplianceRegistryPathNotCollectedError';
  }
}

function assertValidComplianceItemNames(settings: unknown): void {
  if (!settings || typeof settings !== 'object') return;
  const items = (settings as { items?: unknown }).items;
  if (!Array.isArray(items)) return;
  const objects = items.filter((item): item is { name?: unknown } => !!item && typeof item === 'object');
  const names = duplicateComplianceItemNames(objects);
  if (names.length > 0) throw new DuplicateComplianceItemNameError(names);
  const overlong = overlongComplianceItemNames(objects);
  if (overlong.length > 0) throw new ComplianceItemNameTooLongError(overlong);
  const uncollectable = uncollectableComplianceRegistryPaths(settings);
  if (uncollectable.length > 0) throw new ComplianceRegistryPathNotCollectedError(uncollectable);
}

/**
 * The authenticated user on whose behalf a warranty consent may be stamped.
 * Supplied OUT OF BAND by the HTTP routes — never read from the payload, and
 * never available to `manage_policy_feature_link`, which is why an assistant
 * cannot switch collection on. `null`/`undefined` means "this caller cannot
 * accept a licence".
 */
export type WarrantyConsentActor = { userId: string } | null | undefined;

/**
 * Validates a warranty inline-settings payload and returns the value to store.
 *
 * Contract, in order:
 *  1. `warrantyInlineSettingsSchema` has no `consent` key and is `.strict()`,
 *     so a client-supplied acceptance THROWS here rather than being stripped
 *     (D3). The HTTP routes catch this earlier and return a coded 400; this
 *     parse is the backstop for every other caller.
 *  2. Not enabling collection (absent block, or `enabled: false`) stores the
 *     parsed value as-is. Any previously recorded acceptance goes with the old
 *     block: re-enabling later re-consents rather than silently reusing an
 *     acceptance by a user who may have left the partner.
 *  3. Enabling with a still-current acceptance already on the row carries that
 *     acceptance forward verbatim, so an unrelated threshold edit does not
 *     churn `acceptedAt` or re-attribute who accepted.
 *  4. Enabling with no acceptance — or one naming a superseded EULA id (D2) —
 *     stamps a fresh one from `actor` and the SERVER clock, or throws when
 *     there is no actor.
 *
 * Exported for direct unit testing: this function is the whole of the consent
 * rule, and it is the thing worth pinning.
 */
export function resolveWarrantyInlineSettingsForWrite(
  incoming: unknown,
  stored: unknown,
  actor: WarrantyConsentActor,
): unknown {
  if (incoming === undefined || incoming === null) return incoming;

  const parsed = warrantyInlineSettingsSchema.parse(incoming);
  if (parsed.hpCmsl?.enabled !== true) return parsed;

  if (warrantyHpCmslCollectionEffective(stored)) {
    const carried = readRecordedWarrantyHpCmslConsent(stored) as WarrantyHpCmslConsent;
    return { ...parsed, hpCmsl: { enabled: true, consent: carried } };
  }

  if (!actor?.userId) {
    throw new WarrantyConsentError(
      'Enabling HP CMSL warranty collection records an acceptance of HP\'s licence, which requires an authenticated user. This caller cannot record one.',
    );
  }

  return {
    ...parsed,
    hpCmsl: {
      enabled: true,
      consent: {
        acceptedByUserId: actor.userId,
        acceptedAt: new Date().toISOString(),
        eulaId: HP_CMSL_EULA_ID,
      },
    },
  };
}

/** Keep the compatibility mirror and mutation response faithful to the interval row. */
async function reloadMonitorsInterval(
  link: typeof configPolicyFeatureLinks.$inferSelect,
  executor: DbExecutor,
) {
  const [settings] = await executor
    .select({ checkIntervalSeconds: configPolicyMonitoringSettings.checkIntervalSeconds })
    .from(configPolicyMonitoringSettings)
    .where(eq(configPolicyMonitoringSettings.featureLinkId, link.id))
    .limit(1);
  const inlineSettings = { ...(link.inlineSettings as Record<string, unknown> | null ?? {}) };
  const previousInterval = inlineSettings.checkIntervalSeconds;
  delete inlineSettings.checkIntervalSeconds;
  if (settings) inlineSettings.checkIntervalSeconds = settings.checkIntervalSeconds;
  if (previousInterval !== inlineSettings.checkIntervalSeconds) {
    await executor.update(configPolicyFeatureLinks).set({ inlineSettings })
      .where(eq(configPolicyFeatureLinks.id, link.id));
  }
  return { ...link, inlineSettings };
}

/**
 * Options for feature-link writes. `executionAuthority` is the stored authority
 * a route captured from a devices:execute + MFA caller (see
 * routes/configurationPolicies/securityQuarantineGate.ts). For a `security`
 * link it is persisted only while auto-quarantine is effectively on; any
 * security settings write without one clears the stamp (detect-only).
 */
export type FeatureLinkWriteOptions = {
  executionAuthority?: SensitiveDataAuthorityValues | null;
  /**
   * `security_agents` links only (#6960): the caller has verified the writer may
   * arm installs (devices.execute + MFA). Absent means NOT authorized, so a
   * caller that never checked (the AI tool, a future job) cannot enable a vendor.
   */
  securityAgentsArmAuthorized?: boolean;
  /**
   * `oem_updates` links only (#11070): the caller has verified the writer may
   * arm vendor updates (devices.execute + MFA). Absent means NOT authorized, so
   * the AI tool and any future job can narrow a link but never arm one.
   */
  oemUpdatesArmAuthorized?: boolean;
  /**
   * `patch` links only (#13202): the caller has verified the writer may turn
   * on BitLocker suspension before restarts (devices.execute + MFA). Absent
   * means NOT authorized, so the AI tool and any future job can turn it off
   * but never on.
   */
  patchBitLockerArmAuthorized?: boolean;
  /**
   * `backup` links only (#13261): do NOT attach the partner's built-in backup
   * continuity monitors alongside the new link. Policy copy sets it so a copy
   * reproduces its source (including a detach the MSP made there).
   */
  skipBuiltInBackupMonitors?: boolean;
  /**
   * `automation` and `compliance` links only: the writer's script authority
   * (`codeAuthorityFor` in configPolicyCodeAuthoring.ts). Settings that run a
   * script or a command are refused without it, so a caller that never
   * checked cannot store them; settings that run no code ignore it.
   */
  codeAuthority?: ConfigPolicyCodeAuthority | null;
  /**
   * `updateFeatureLink` only: called with the link as read under the update's
   * row lock, before the write. A caller that records the previous values (the
   * route's audit) takes them from here, not from a read made before the lock,
   * which another writer may have changed since.
   */
  onLockedPrevious?: (previous: typeof configPolicyFeatureLinks.$inferSelect) => void;
};

/**
 * Options for removing a feature link: the caller's authority, read for the
 * code a parent's link brings back and for a `pam` link (configPolicyPamLink.ts).
 */
export type FeatureLinkRemoveOptions = PolicyInEffectOptions;

/**
 * The `oem_updates` settings in effect on a policy before a new link is added:
 * the one it inherits (the effective view returns the parent's link while the
 * policy has none of its own). Read in the caller's context; a parent it cannot
 * see reads as null, which only makes the arming check stricter.
 */
async function effectiveOemUpdatesSettings(configPolicyId: string, executor: DbExecutor): Promise<unknown> {
  const [row] = await executor
    .select({ inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings })
    .from(configPolicyEffectiveFeatureLinks)
    .where(
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'oem_updates'),
      ),
    )
    .limit(1);
  return row?.inlineSettings ?? null;
}

/**
 * The patch settings in effect on a policy before a new patch link is added
 * (#13202): the link it inherits (the effective view returns the parent's link
 * while the policy has none of its own), normalized row first. Read in the
 * caller's context; a parent it cannot see reads as null, which only makes the
 * check stricter.
 */
async function effectivePatchBitLockerSettings(configPolicyId: string, executor: DbExecutor): Promise<unknown> {
  const [row] = await executor
    .select({ id: configPolicyEffectiveFeatureLinks.id, inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings })
    .from(configPolicyEffectiveFeatureLinks)
    .where(
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch'),
      ),
    )
    .limit(1);
  if (!row) return null;
  return { rebootSuspendBitLocker: await patchLinkSuspendsBitLocker(row.id, row.inlineSettings, executor) };
}

/**
 * OD-11 (#10190): a newly created Breeze Assist (helper) feature link deploys
 * Assist unless the request decides `enabled` itself. Create path only:
 * updates store what they are sent. Devices with no helper policy are
 * unaffected (HELPER_DEFAULTS.enabled stays false in helperSettings.ts),
 * because defaulting those on would silently install software on every
 * existing customer's machines (OD-11 option c, rejected).
 */
function withHelperCreateDefaults(inlineSettings: unknown): Record<string, unknown> {
  const settings =
    inlineSettings !== null && typeof inlineSettings === 'object' && !Array.isArray(inlineSettings)
      ? (inlineSettings as Record<string, unknown>)
      : {};
  return settings.enabled === undefined ? { ...settings, enabled: true } : settings;
}

/**
 * The inline schedules that carry a time zone of their own: where it is, and the fields that decide when it runs.
 * `runsByZone`: whether this one does, for a feature where not every schedule does.
 */
const INLINE_SCHEDULES: Partial<Record<ConfigFeatureType, {
  at: readonly string[];
  keys: readonly string[];
  runsByZone?: (schedule: Record<string, unknown>) => boolean;
}>> = {
  backup: { at: ['schedule'], keys: ['frequency', 'time', 'timezone', 'dayOfWeek', 'dayOfMonth', 'windowStart', 'windowEnd'] },
  sensitive_data: {
    at: [],
    keys: ['scheduleType', 'intervalMinutes', 'cron', 'timezone'],
    runsByZone: (schedule) => schedule.scheduleType === 'cron',
  },
};

function inlineScheduleOf(settings: unknown, at: readonly string[]): Record<string, unknown> | null {
  let value = settings;
  for (const key of at) value = (value as Record<string, unknown> | null | undefined)?.[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The settings with the spaces around their schedule's time zone removed: its readers ignore them. */
function withTrimmedInlineTimeZone<T>(featureType: ConfigFeatureType, settings: T): T {
  const at = INLINE_SCHEDULES[featureType]?.at;
  if (!at || !inlineScheduleOf(settings, at)) return settings;
  const trim = (value: unknown, path: readonly string[]): unknown => {
    const [key, ...rest] = path;
    if (key === undefined) return withTrimmedTimeZone(value);
    const parent = value as Record<string, unknown>;
    return { ...parent, [key]: trim(parent[key], rest) };
  };
  return trim(settings, at) as T;
}

/**
 * The refusal for an inline schedule with an unknown time zone, or null.
 * `stored` is what the link holds now (absent for a new link): a schedule sent
 * back as it is stored is not refused. Checked here and not in the route
 * schemas because the assistant's `manage_policy_feature_link` reaches the
 * service with settings no schema has seen. An empty zone means the default.
 * `maintenance` has its own schema, `automation` its trigger list
 * (configPolicyAutomationTriggers.ts).
 */
function inlineTimeZoneRefusal(featureType: ConfigFeatureType, settings: unknown, stored?: unknown): ScheduleTimeZoneError | null {
  const schedule = INLINE_SCHEDULES[featureType];
  const next = schedule && inlineScheduleOf(settings, schedule.at);
  if (!next?.timezone || schedule!.runsByZone?.(next) === false) return null;
  if (!refusesScheduleTimeZone(schedule!.keys, next, inlineScheduleOf(stored, schedule!.at))) return null;
  return new ScheduleTimeZoneError([...schedule!.at, 'timezone']);
}

/**
 * Whether `addFeatureLink` would accept these settings for a new link: the
 * same per-feature schema and rule-set-name checks it and
 * `decomposeInlineSettings` run, read-only. Copy (#12309) runs it before any
 * write, so stored settings that no longer pass today's checks are left behind
 * in the dry run too, instead of failing the real copy. Keep it in step with
 * the parses at the top of `addFeatureLink`.
 *
 * False only for a validation failure; anything else is rethrown.
 */
export function featureLinkSettingsWritable(featureType: ConfigFeatureType, inlineSettings: unknown): boolean {
  try {
    if (inlineSettings !== undefined && inlineSettings !== null) {
      configFeatureInlineSettingsSchema.parse(inlineSettings);
      switch (featureType) {
        case 'pam': pamInlineSettingsSchema.parse(inlineSettings); break;
        case 'vulnerability': vulnerabilityInlineSettingsSchema.parse(inlineSettings); break;
        case 'device_lifecycle': deviceLifecycleInlineSettingsSchema.parse(inlineSettings); break;
        case 'system_protection': systemProtectionInlineSettingsSchema.parse(inlineSettings); break;
        case 'warranty': warrantyInlineSettingsSchema.parse(inlineSettings); break;
        case 'remote_access': remoteAccessInlineSettingsSchema.parse(inlineSettings); break;
        default: break;
      }
    }
    // These two parse even an absent value.
    if (featureType === 'containment') containmentInlineSettingsSchema.parse(inlineSettings);
    if (featureType === 'wake_on_lan') wakeOnLanInlineSettingsSchema.parse(inlineSettings);
    if (featureType === 'compliance') assertValidComplianceItemNames(inlineSettings);
    if (featureType === 'automation') {
      const items = (inlineSettings as { items?: unknown } | null | undefined)?.items;
      for (const item of Array.isArray(items) ? items : []) resolveItemTriggers((item ?? {}) as Record<string, unknown>, undefined);
    }
    if (inlineTimeZoneRefusal(featureType, withTrimmedInlineTimeZone(featureType, inlineSettings))) return false;
    assertDecomposableInlineSettings(featureType, inlineSettings);
    return true;
  } catch (err) {
    if (
      err instanceof z.ZodError
      || err instanceof DuplicateComplianceItemNameError
      || err instanceof ComplianceItemNameTooLongError
      || err instanceof ComplianceRegistryPathNotCollectedError
      || err instanceof AutomationTriggerError
    ) {
      return false;
    }
    throw err;
  }
}

export async function addFeatureLink(
  configPolicyId: string,
  featureType: ConfigFeatureType,
  featurePolicyId?: string | null,
  inlineSettings?: unknown,
  consentActor?: WarrantyConsentActor,
  executor: DbExecutor = db,
  options: FeatureLinkWriteOptions = {},
) {
  if (inlineSettings !== undefined && inlineSettings !== null) {
    inlineSettings = configFeatureInlineSettingsSchema.parse(inlineSettings);
  }

  if (featureType === 'helper') {
    inlineSettings = withHelperCreateDefaults(inlineSettings);
  }

  if (featureType === 'pam' && inlineSettings !== undefined && inlineSettings !== null) {
    pamInlineSettingsSchema.parse(inlineSettings);
  }
  // A pam link needs the caller's pam.manage_policy with MFA, judged here from
  // its authority (the routes, copy and AI tools also check first).
  assertPamLinkWriteAuthorized(featureType, options.codeAuthority);

  if (featureType === 'vulnerability' && inlineSettings !== undefined && inlineSettings !== null) {
    vulnerabilityInlineSettingsSchema.parse(inlineSettings);
  }

  if (featureType === 'device_lifecycle' && inlineSettings !== undefined && inlineSettings !== null) {
    inlineSettings = deviceLifecycleInlineSettingsSchema.parse(inlineSettings);
  }

  // Strict parse, and store the PARSED result: unknown keys are rejected rather
  // than persisted-and-echoed as if they took effect, and defaults are filled so
  // the stored blob is a complete decision. Service-level backstop for callers
  // that bypass the HTTP route (the AI manage_policy_feature_link tool).
  if (featureType === 'system_protection' && inlineSettings !== undefined && inlineSettings !== null) {
    inlineSettings = systemProtectionInlineSettingsSchema.parse(inlineSettings);
  }

  if (featureType === 'containment') {
    if (featurePolicyId) throw new Error('containment is inline-only; featurePolicyId must not be set');
    inlineSettings = containmentInlineSettingsSchema.parse(inlineSettings);
  }

  if (featureType === 'wake_on_lan') {
    if (featurePolicyId) throw new Error('wake_on_lan is inline-only; featurePolicyId must not be set');
    inlineSettings = wakeOnLanInlineSettingsSchema.parse(inlineSettings);
  }

  // #5511 W02: warranty gains an hpCmsl block whose consent only the server may
  // write. There is no stored row yet on this path, so `stored` is null and an
  // enable always stamps fresh.
  if (featureType === 'warranty' && inlineSettings !== undefined && inlineSettings !== null) {
    inlineSettings = resolveWarrantyInlineSettingsForWrite(inlineSettings, null, consentActor);
  }

  // Service-level backstop for callers that bypass the HTTP route's validation
  // (the AI manage_policy_feature_link tool calls this directly). Validates the
  // combined capability + consent shape and stores the PARSED result so unknown
  // keys are stripped from the JSONB mirror on every path (an AI-guessed key
  // like `remoteDesktop` must not be persisted-and-echoed as if it took effect
  // — the runtime readers would silently ignore it). Decompose below re-picks
  // the consent subset for the normalized row (#2320).
  if (featureType === 'remote_access' && inlineSettings !== undefined && inlineSettings !== null) {
    inlineSettings = remoteAccessInlineSettingsSchema.parse(inlineSettings);
  }

  if (featureType === 'compliance') assertValidComplianceItemNames(inlineSettings);

  inlineSettings = withTrimmedInlineTimeZone(featureType, inlineSettings);
  const timeZoneRefusal = inlineTimeZoneRefusal(featureType, inlineSettings);
  if (timeZoneRefusal) throw timeZoneRefusal;

  // #6960: service-level backstop for the route/AI checks (arming authorization,
  // NULL featurePolicyId, strict settings, enableable vendors). A link without
  // settings is invalid, so `null` is validated rather than skipped.
  if (featureType === 'security_agents') {
    inlineSettings = assertSecurityAgentsLinkWrite({
      featurePolicyId: featurePolicyId ?? null,
      inlineSettings: inlineSettings ?? null,
      armAuthorized: options.securityAgentsArmAuthorized === true,
    });
  }

  // #11070: service-level backstop for the route/AI checks (arming authorization
  // against what is in effect now, NULL featurePolicyId, strict settings, closed
  // gates). The inherited link is read only when this write could arm at all:
  // `armsBeyond(null, next)` is false exactly when no previous could make it arm.
  if (featureType === 'oem_updates') {
    const armAuthorized = options.oemUpdatesArmAuthorized === true;
    const previous = !armAuthorized && armsBeyond(null, inlineSettings ?? null)
      ? await effectiveOemUpdatesSettings(configPolicyId, executor)
      : null;
    inlineSettings = assertOemUpdatesLinkWrite({
      featurePolicyId: featurePolicyId ?? null,
      previous,
      next: inlineSettings ?? null,
      armAuthorized,
    });
  }

  // #13202: service-level backstop for the route/AI checks on BitLocker
  // suspension before restarts, against what is in effect now. The inherited
  // link is read only when this write asks for it and is not authorized.
  if (
    featureType === 'patch'
    && options.patchBitLockerArmAuthorized !== true
    && patchBitLockerTurnsOn(null, inlineSettings ?? null)
  ) {
    assertPatchBitLockerLinkWrite({
      previous: await effectivePatchBitLockerSettings(configPolicyId, executor),
      next: inlineSettings ?? null,
      armAuthorized: false,
    });
  }

  // A new link's items get new keys, whatever keys the settings carry.
  const normalizedAutomation = featureType === 'automation'
    ? await normalizeConfigPolicyAutomationSettings(inlineSettings, { freshKeys: true })
    : null;
  if (normalizedAutomation) inlineSettings = normalizedAutomation.settings;

  const added = await executor.transaction(async (tx) => {
    const effectiveInlineSettings =
      featureType === 'patch'
        ? normalizePatchInlineSettings(inlineSettings)
        : inlineSettings;

    if (normalizedAutomation) {
      await authorizeConfigPolicyAutomationSettings(tx, configPolicyId, normalizedAutomation.actions);
    }
    await assertConfigPolicyCodeAuthoringAllowed(tx, featureType, effectiveInlineSettings, options.codeAuthority);

    // ON CONFLICT DO NOTHING instead of catch-and-map: callers run inside the
    // withDbAccessContext transaction, and postgres.js re-throws a raised
    // unique violation at commit time even after it's caught by the caller,
    // turning a mapped 409 back into a raw 500 (see createCatalogItem in
    // catalogService.ts). `config_feature_links_unique` (config_policy_id,
    // feature_type) is the only non-PK unique constraint on this table, so a
    // bare onConflictDoNothing only ever suppresses that duplicate-link case.
    // Callers must treat a null return as "already linked".
    const [link] = await tx
      .insert(configPolicyFeatureLinks)
      .values({
        configPolicyId,
        featureType,
        featurePolicyId: featurePolicyId ?? null,
        // Keep JSONB as a compatibility/UI mirror; runtime must read normalized settings.
        inlineSettings: effectiveInlineSettings ?? null,
        ...(securityLinkAuthorityColumns(featureType, effectiveInlineSettings, options.executionAuthority) ?? {}),
      })
      .onConflictDoNothing()
      .returning();

    if (!link) return null;

    // Decompose inlineSettings into normalized per-feature table
    if (
      featureType === 'patch'
      || effectiveInlineSettings
      || (featureType === 'backup' && featurePolicyId)
    ) {
      await decomposeInlineSettings(
        link.id,
        featureType,
        featureType === 'backup' ? (effectiveInlineSettings ?? {}) : effectiveInlineSettings,
        tx
      );
    }

    // #13261: backup alerting is on by default. A policy that gains backup
    // gains the partner's built-in backup continuity monitors in the same
    // transaction (owner decision 2026-12-04; the one exception to built-ins
    // starting unattached). Lazy import: the helper imports this module.
    if (featureType === 'backup' && !options.skipBuiltInBackupMonitors) {
      const { attachBuiltInBackupMonitorsToPolicy } = await import('./monitors/builtInBackupMonitorAttach');
      await attachBuiltInBackupMonitorsToPolicy(tx, configPolicyId);
    }

    // #6960: generate the software policy this link enforces, in the same
    // transaction, so an enable returns with its rule in place and a missing
    // catalog package refuses the whole write.
    if (featureType === 'security_agents') {
      await syncManagedSoftwarePolicy(
        tx,
        { id: link.id, configPolicyId, inlineSettings: effectiveInlineSettings ?? null },
        { actorUserId: consentActor?.userId ?? null, onMissingCatalog: 'refuse' },
      );
    }

    return featureType === 'monitors' ? reloadMonitorsInterval(link, tx) : link;
  });
  // A policy that gains compliance can take precedence over the policy whose
  // rules a device followed until now; alerts those rules raised close.
  if (added && featureType === 'compliance') {
    scheduleComplianceAlertReconcile({ configPolicyId }, 'feature-link-add');
  }
  // A vendor-updates link changes which link wins for the policy's devices (#11242).
  if (added && featureType === 'oem_updates') {
    scheduleOemPolicySideRefresh({ configPolicyId }, 'feature-link-add');
  }
  if (added && featureType === 'patch') {
    schedulePatchComplianceMarks({ kind: 'policy', configPolicyId });
  }
  // #9619: a Peripheral Control link is authoritative for which devices get the
  // linked peripheral policy; linking moves devices in/out of it.
  if (added && featureType === 'peripheral_control' && added.featurePolicyId) {
    schedulePeripheralLinkReconcile(
      { configPolicyId, peripheralPolicyIds: [added.featurePolicyId], standalone: true },
      'feature-link-add',
    );
  }
  return added;
}

/** Internal mutation lookup; caller must first authorize access to the policy. */
export async function getRetiredFeatureLink(configPolicyId: string, linkId: string) {
  const [link] = await db.select({ id: configPolicyFeatureLinks.id, featureType: configPolicyFeatureLinks.featureType })
    .from(configPolicyFeatureLinks)
    .where(and(
      eq(configPolicyFeatureLinks.configPolicyId, configPolicyId),
      eq(configPolicyFeatureLinks.id, linkId),
      inArray(configPolicyFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
    ))
    .limit(1);
  return link ?? null;
}

export async function updateFeatureLink(
  linkId: string,
  updates: { featurePolicyId?: string | null; inlineSettings?: unknown },
  configPolicyId?: string,
  consentActor?: WarrantyConsentActor,
  executor: DbExecutor = db,
  options: FeatureLinkWriteOptions = {},
) {
  if (updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
    updates.inlineSettings = configFeatureInlineSettingsSchema.parse(updates.inlineSettings);
  }

  let updatedComplianceOf: string | null = null;
  let updatedOemUpdatesOf: string | null = null;
  let peripheralLinkChange: { configPolicyId: string; policyIds: string[] } | null = null;
  const result = await executor.transaction(async (tx) => {
    // Fetch current link to get featureType, scoped to configPolicyId when provided
    const conditions = [eq(configPolicyFeatureLinks.id, linkId)];
    if (configPolicyId) {
      conditions.push(eq(configPolicyFeatureLinks.configPolicyId, configPolicyId));
    }
    // Under a row lock: a concurrent update of the same link waits, so the
    // previous state handed to the caller is the one this write replaces.
    const [existing] = await tx
      .select()
      .from(configPolicyFeatureLinks)
      .where(and(...conditions))
      .limit(1)
      .for('update');
    if (!existing) return null;
    if (isRetiredConfigFeatureType(existing.featureType)) {
      throw new Error(`Feature link ${linkId} is retired (${existing.featureType}); it cannot be edited`);
    }
    if (options.onLockedPrevious) {
      // The previous state is what the link applied, read like listFeatureLinks
      // reads it: the normalized rows win over the JSON mirror, which can be
      // stale (a monitor delete cascades only the normalized rows).
      const assembled = await assembleInlineSettings(existing.featureType as ConfigFeatureType, existing.id, tx);
      let previousInlineSettings: unknown = existing.inlineSettings;
      if (assembled !== null) {
        if (existing.featureType === 'patch') {
          previousInlineSettings = normalizePatchInlineSettings(assembled);
        } else if (existing.featureType === 'remote_access') {
          // The normalized row holds only the consent fields; the rest lives in the mirror.
          const mirror = existing.inlineSettings && typeof existing.inlineSettings === 'object' && !Array.isArray(existing.inlineSettings)
            ? existing.inlineSettings as Record<string, unknown>
            : {};
          previousInlineSettings = { ...mirror, ...(assembled as Record<string, unknown>) };
        } else {
          previousInlineSettings = assembled;
        }
      }
      options.onLockedPrevious({ ...existing, inlineSettings: previousInlineSettings });
    }

    assertPamLinkWriteAuthorized(existing.featureType, options.codeAuthority);

    if (existing.featureType === 'pam' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      pamInlineSettingsSchema.parse(updates.inlineSettings);
    }

    if (existing.featureType === 'vulnerability' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      vulnerabilityInlineSettingsSchema.parse(updates.inlineSettings);
    }

    if (existing.featureType === 'device_lifecycle' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      updates.inlineSettings = deviceLifecycleInlineSettingsSchema.parse(updates.inlineSettings);
    }

    if (existing.featureType === 'system_protection' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      updates.inlineSettings = systemProtectionInlineSettingsSchema.parse(updates.inlineSettings);
    }

    if (existing.featureType === 'containment') {
      if (updates.featurePolicyId) throw new Error('containment is inline-only; featurePolicyId must not be set');
      if (updates.inlineSettings !== undefined) {
        updates.inlineSettings = containmentInlineSettingsSchema.parse(updates.inlineSettings);
      }
    }

    if (existing.featureType === 'wake_on_lan') {
      if (updates.featurePolicyId) throw new Error('wake_on_lan is inline-only; featurePolicyId must not be set');
      if (updates.inlineSettings !== undefined) {
        updates.inlineSettings = wakeOnLanInlineSettingsSchema.parse(updates.inlineSettings);
      }
    }

    // #6960: same backstop as addFeatureLink, on whichever fields are sent.
    if (existing.featureType === 'security_agents') {
      const parsed = assertSecurityAgentsLinkWrite({
        featurePolicyId: updates.featurePolicyId,
        inlineSettings: updates.inlineSettings,
        armAuthorized: options.securityAgentsArmAuthorized === true,
      });
      if (updates.inlineSettings !== undefined) updates.inlineSettings = parsed;
    }

    // #11070: same backstop as addFeatureLink, compared with the stored row.
    if (existing.featureType === 'oem_updates') {
      const parsed = assertOemUpdatesLinkWrite({
        featurePolicyId: updates.featurePolicyId,
        previous: existing.inlineSettings,
        next: updates.inlineSettings,
        armAuthorized: options.oemUpdatesArmAuthorized === true,
      });
      if (updates.inlineSettings !== undefined) updates.inlineSettings = parsed;
    }

    // #13202: same backstop as addFeatureLink, compared with the stored link
    // under its row lock (normalized row first, as listFeatureLinks reads it).
    if (
      existing.featureType === 'patch'
      && options.patchBitLockerArmAuthorized !== true
      && patchBitLockerTurnsOn(null, updates.inlineSettings)
    ) {
      assertPatchBitLockerLinkWrite({
        previous: { rebootSuspendBitLocker: await patchLinkSuspendsBitLocker(existing.id, existing.inlineSettings, tx) },
        next: updates.inlineSettings,
        armAuthorized: false,
      });
    }

    // #5511 W02: same consent rule as addFeatureLink, but with the row's
    // current settings in hand so a still-current acceptance survives an
    // unrelated edit. REPLACE semantics (not merge, contract D5): settings sent
    // without an hpCmsl block drop it, which revokes collection.
    if (existing.featureType === 'warranty' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      updates.inlineSettings = resolveWarrantyInlineSettingsForWrite(
        updates.inlineSettings,
        existing.inlineSettings,
        consentActor,
      );
    }

    // Same service-level backstop as addFeatureLink (AI tool path) — see #2320.
    // remote_access updates use MERGE semantics: the incoming payload is
    // validated + stripped, then merged over the (validated) currently stored
    // blob. The blob is written by two surfaces — the RemoteAccessTab edits the
    // capability fields, the consent fields (#1694) have no UI and arrive via
    // the AI tool — and decompose below re-creates the normalized consent row
    // from scratch with schema defaults. A replace-semantics partial update
    // (e.g. AI sending only {webrtcDesktop: false}) would silently reset
    // sessionPromptMode 'consent' → 'notify' and, inversely, a consent-only
    // update would drop every capability key from the mirror, fail-open
    // re-enabling deliberately disabled capabilities via the permissive
    // baseline. Merging closes both holes; fields can only be changed, never
    // implicitly reset (every field has a spec default anyway).
    // Set when the settings row must get a value the mirror leaves out (below).
    let remoteAccessRowSettings: Record<string, unknown> | undefined;
    if (existing.featureType === 'remote_access' && updates.inlineSettings !== undefined && updates.inlineSettings !== null) {
      const incoming = remoteAccessInlineSettingsSchema.parse(updates.inlineSettings);
      // Tolerate malformed/legacy stored blobs on the read side: safeParse and
      // fall back to {} rather than making the whole update impossible.
      const stored = remoteAccessInlineSettingsSchema.safeParse(existing.inlineSettings ?? {});
      // The normalized settings row is authoritative for the consent fields
      // (reads merge it over the mirror the same way). A link whose mirror
      // lacks them (written through a path that sent no consent keys) must
      // keep the row's stored values, not pick up today's schema defaults.
      const [storedConsentRow] = await tx
        .select({
          sessionPromptMode: configPolicyRemoteAccessSettings.sessionPromptMode,
          consentUnavailableBehavior: configPolicyRemoteAccessSettings.consentUnavailableBehavior,
          notifyOnSessionEnd: configPolicyRemoteAccessSettings.notifyOnSessionEnd,
          showActiveIndicator: configPolicyRemoteAccessSettings.showActiveIndicator,
          technicianIdentityLevel: configPolicyRemoteAccessSettings.technicianIdentityLevel,
          allowUserEndSession: configPolicyRemoteAccessSettings.allowUserEndSession,
        })
        .from(configPolicyRemoteAccessSettings)
        .where(eq(configPolicyRemoteAccessSettings.featureLinkId, existing.id))
        .limit(1);
      const storedConsent = storedConsentRow
        ? remoteAccessInlineSettingsSchema.pick({
            sessionPromptMode: true,
            consentUnavailableBehavior: true,
            notifyOnSessionEnd: true,
            showActiveIndicator: true,
            technicianIdentityLevel: true,
            allowUserEndSession: true,
          }).safeParse(storedConsentRow)
        : null;
      const merged: Record<string, unknown> = {
        ...(stored.success ? stored.data : {}),
        ...(storedConsent?.success ? storedConsent.data : {}),
        ...incoming,
      };
      // A no-answer behaviour that only the settings row holds (no request
      // ever named it) and that this edit does not set stays out of the
      // mirror, so the stored shape keeps telling it apart from a value an
      // administrator chose. The row keeps its value (decomposed from `merged`).
      const mirrorCarriedNoAnswer = existing.inlineSettings !== null
        && typeof existing.inlineSettings === 'object'
        && 'consentUnavailableBehavior' in (existing.inlineSettings as Record<string, unknown>);
      if (!mirrorCarriedNoAnswer && !('consentUnavailableBehavior' in incoming) && 'consentUnavailableBehavior' in merged) {
        const { consentUnavailableBehavior: _rowOnly, ...mirror } = merged;
        remoteAccessRowSettings = merged;
        updates.inlineSettings = mirror;
      } else {
        updates.inlineSettings = merged;
      }
    }

    if (existing.featureType === 'automation' && updates.inlineSettings !== undefined) {
      // The live items' keys and trigger lists, which the items this save
      // writes may keep (none to read for a save that empties the link).
      const incoming = (updates.inlineSettings as { items?: unknown } | null)?.items;
      const liveItems = Array.isArray(incoming) && incoming.length > 0
        ? await readLiveAutomationItems(tx, linkId)
        : [];
      const normalized = await normalizeConfigPolicyAutomationSettings(updates.inlineSettings, { liveItems });
      updates.inlineSettings = normalized.settings;
      await authorizeConfigPolicyAutomationSettings(tx, existing.configPolicyId, normalized.actions);
      // The rewrite below deletes the live rows and keeps the retired ones. A
      // link left with only retired rows that no longer run anywhere drops out
      // of resolution (resolveAutomationAssignmentForDevice), so the next
      // policy in line takes over its devices: judged like removing the link.
      const items = (normalized.settings as { items?: unknown[] }).items;
      if (!Array.isArray(items) || items.length === 0) {
        const [retired] = await tx
          .select({ id: configPolicyAutomations.id })
          .from(configPolicyAutomations)
          .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNotNull(configPolicyAutomations.retiredAt)))
          .limit(1);
        if (retired) {
          const [retiredInEffect] = await tx
            .select({ id: configPolicyAutomations.id })
            .from(configPolicyAutomations)
            .where(and(
              eq(configPolicyAutomations.featureLinkId, linkId),
              isNotNull(configPolicyAutomations.retiredAt),
              automationRowInEffect(),
            ))
            .limit(1);
          if (!retiredInEffect) {
            await assertCodeHandoffAllowed(
              tx,
              existing.configPolicyId,
              // The link stays, holding only rows no device runs.
              { scopes: 'all', featureType: 'automation', ownLinkKept: true },
              options.codeAuthority,
            );
          }
        }
      }
    }

    // Judged on the settings being saved: an edit that keeps a script or a
    // command needs the writer's script authority; one that removes them does not.
    if (updates.inlineSettings !== undefined) {
      await assertConfigPolicyCodeAuthoringAllowed(
        tx, existing.featureType, updates.inlineSettings, options.codeAuthority,
        // The rows in effect, not the link's JSON mirror.
        async () => (await tx.select({ actions: configPolicyAutomations.actions }).from(configPolicyAutomations)
          .where(and(eq(configPolicyAutomations.featureLinkId, linkId), automationRowInEffect())))
          .flatMap((row) => (Array.isArray(row.actions) ? row.actions : [])),
      );
    }

    const setValues: Record<string, unknown> = { updatedAt: new Date() };
    const normalizedInlineSettings =
      existing.featureType === 'patch' && updates.inlineSettings !== undefined
        ? normalizePatchInlineSettings(updates.inlineSettings)
        : withTrimmedInlineTimeZone(existing.featureType as ConfigFeatureType, updates.inlineSettings);
    if (updates.featurePolicyId !== undefined) setValues.featurePolicyId = updates.featurePolicyId;
    if (updates.inlineSettings !== undefined) {
      // Keep JSONB as a compatibility/UI mirror; runtime must read normalized settings.
      setValues.inlineSettings = normalizedInlineSettings;
      Object.assign(
        setValues,
        securityLinkAuthorityColumns(existing.featureType, normalizedInlineSettings, options.executionAuthority) ?? {},
      );
    }

    // Validate BEFORE any write. The normalized rows are replaced further down
    // with delete-then-decompose, and decompose is where the per-feature schema
    // throws — so without this the delete would already have run against an
    // invalid payload.
    if (updates.inlineSettings !== undefined) {
      const featureType = existing.featureType as ConfigFeatureType;
      assertDecomposableInlineSettings(featureType, normalizedInlineSettings);
      if (inlineTimeZoneRefusal(featureType, normalizedInlineSettings)) {
        const stored = await assembleInlineSettings(featureType, existing.id, tx) ?? existing.inlineSettings;
        const refusal = inlineTimeZoneRefusal(featureType, normalizedInlineSettings, stored);
        if (refusal) throw refusal;
      }
    }

    const [updated] = await tx
      .update(configPolicyFeatureLinks)
      .set(setValues)
      .where(eq(configPolicyFeatureLinks.id, linkId))
      .returning();

    // A backup featurePolicyId selects the profile (or legacy destination)
    // materialized into config_policy_backup_settings. Rebuild that row even
    // when callers omit inlineSettings, otherwise the link can say profile B
    // while runtime keeps applying the previously materialized profile A.
    const backupReferenceChanged =
      existing.featureType === 'backup'
      && updates.featurePolicyId !== undefined
      && updates.featurePolicyId !== existing.featurePolicyId;

    // If settings or the backup reference changed, replace normalized rows
    // (delete + re-insert) from the updated reference and effective mirror.
    if (updates.inlineSettings !== undefined || backupReferenceChanged) {
      const featureType = existing.featureType as ConfigFeatureType;
      const settingsToDecompose =
        updates.inlineSettings !== undefined
          ? remoteAccessRowSettings ?? normalizedInlineSettings
          : existing.inlineSettings;
      await deleteNormalizedRows(linkId, featureType, tx);
      if (
        featureType === 'patch'
        || settingsToDecompose
        || (featureType === 'backup' && updates.featurePolicyId)
      ) {
        await decomposeInlineSettings(
          linkId,
          featureType,
          featureType === 'backup' ? (settingsToDecompose ?? {}) : settingsToDecompose,
          tx
        );
      }
    }

    if (!updated) return null;
    // #6960: re-derive the generated software policy from the new settings.
    if (existing.featureType === 'security_agents' && updates.inlineSettings !== undefined) {
      await syncManagedSoftwarePolicy(
        tx,
        { id: updated.id, configPolicyId: updated.configPolicyId, inlineSettings: updated.inlineSettings },
        { actorUserId: consentActor?.userId ?? null, onMissingCatalog: 'refuse' },
      );
    }
    if (existing.featureType === 'compliance') updatedComplianceOf = existing.configPolicyId;
    if (existing.featureType === 'oem_updates') updatedOemUpdatesOf = existing.configPolicyId;
    if (existing.featureType === 'patch') schedulePatchComplianceMarks({ kind: 'policy', configPolicyId: existing.configPolicyId });
    if (existing.featureType === 'peripheral_control' && updates.featurePolicyId !== undefined) {
      // Re-pointing the link moves devices out of the old policy and into the new one.
      peripheralLinkChange = {
        configPolicyId: existing.configPolicyId,
        policyIds: [existing.featurePolicyId, updated.featurePolicyId]
          .filter((id): id is string => !!id),
      };
    }
    return existing.featureType === 'monitors' ? reloadMonitorsInterval(updated, tx) : updated;
  });
  // A renamed or removed rule set never gets another compliance event, so its
  // open alerts close through the reconcile.
  if (updatedComplianceOf) {
    scheduleComplianceAlertReconcile({ configPolicyId: updatedComplianceOf }, 'feature-link-update');
  }
  if (updatedOemUpdatesOf) {
    scheduleOemPolicySideRefresh({ configPolicyId: updatedOemUpdatesOf }, 'feature-link-update');
  }
  const peripheralChange = peripheralLinkChange as { configPolicyId: string; policyIds: string[] } | null;
  if (peripheralChange && peripheralChange.policyIds.length > 0) {
    schedulePeripheralLinkReconcile(
      {
        configPolicyId: peripheralChange.configPolicyId,
        peripheralPolicyIds: peripheralChange.policyIds,
        standalone: true,
      },
      'feature-link-update',
    );
  }
  return result;
}

/** A feature link is the permanent owner of converted source history. */
async function featureLinkHasRetiredHistory(linkId: string, executor: DbExecutor): Promise<boolean> {
  const [rule] = await executor.select({ id: configPolicyAlertRules.id })
    .from(configPolicyAlertRules)
    .where(and(eq(configPolicyAlertRules.featureLinkId, linkId), isNotNull(configPolicyAlertRules.retiredAt)))
    .limit(1);
  if (rule) return true;
  const [automation] = await executor.select({ id: configPolicyAutomations.id })
    .from(configPolicyAutomations)
    .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNotNull(configPolicyAutomations.retiredAt)))
    .limit(1);
  if (automation) return true;
  const [watch] = await executor.select({ id: configPolicyMonitoringWatches.id })
    .from(configPolicyMonitoringWatches)
    .innerJoin(configPolicyMonitoringSettings, eq(configPolicyMonitoringWatches.settingsId, configPolicyMonitoringSettings.id))
    .where(and(eq(configPolicyMonitoringSettings.featureLinkId, linkId), isNotNull(configPolicyMonitoringWatches.retiredAt)))
    .limit(1);
  return !!watch;
}

export async function removeFeatureLink(linkId: string, configPolicyId: string, options: FeatureLinkRemoveOptions = {}) {
  const removed = await removeFeatureLinkInTransaction(linkId, configPolicyId, options);
  // Emptied or deleted, a compliance link's rules stop applying; the alerts
  // they raised close through the reconcile.
  if (removed?.featureType === 'compliance') {
    scheduleComplianceAlertReconcile({ configPolicyId }, 'feature-link-remove');
  }
  // The policy no longer carries the link, but its devices still need recomputing (#11242).
  if (removed?.featureType === 'oem_updates') {
    scheduleOemPolicySideRefresh({ configPolicyId }, 'feature-link-remove');
  }
  if (removed?.featureType === 'patch') {
    schedulePatchComplianceMarks({ kind: 'policy', configPolicyId });
  }
  // Unlinking returns the peripheral policy to its own targeting (#9619). A
  // `kept` row stayed live, so nothing changed for it.
  if (removed && !('kept' in removed && removed.kept)
    && removed.featureType === 'peripheral_control' && removed.featurePolicyId) {
    schedulePeripheralLinkReconcile(
      { configPolicyId, peripheralPolicyIds: [removed.featurePolicyId], standalone: true },
      'feature-link-remove',
    );
  }
  return removed;
}

/**
 * Notes on the policy that its reach or settings changed, where the change itself
 * leaves no newer row: a removed link or assignment, an assignment edited in place.
 * The schedule look-backs go by it (services/scheduleLookback.ts).
 */
export async function noteConfigPolicyChanged(executor: DbExecutor, configPolicyIds: readonly string[]): Promise<void> {
  if (configPolicyIds.length === 0) return;
  await executor.update(configurationPolicies).set({ updatedAt: new Date() })
    .where(inArray(configurationPolicies.id, [...new Set(configPolicyIds)]));
}

async function removeFeatureLinkInTransaction(linkId: string, configPolicyId: string, options: FeatureLinkRemoveOptions) {
  return db.transaction(async (tx) => {
    const predicate = and(eq(configPolicyFeatureLinks.id, linkId), eq(configPolicyFeatureLinks.configPolicyId, configPolicyId));
    await lockConfigPolicies(tx, [configPolicyId]);
    const [existing] = await tx.select().from(configPolicyFeatureLinks).where(predicate).for('update');
    if (!existing) return null;
    assertPamLinkWriteAuthorized(existing.featureType, options.codeAuthority);

    const [settings] = await tx.select().from(configPolicyMonitoringSettings)
      .where(eq(configPolicyMonitoringSettings.featureLinkId, linkId)).limit(1);
    const inline = (existing.inlineSettings ?? {}) as Record<string, unknown>;
    if (settings || (existing.featureType === 'monitors' && inline.inheritance === 'replace')) {
      const reason = settings ? 'monitoring_settings' as const : 'replace_inheritance' as const;
      // Legacy monitoring links may still own duplicate settings and history.
      if (existing.featureType !== 'monitors') return { ...existing, kept: true as const, reason };
      await tx.delete(configPolicyMonitors).where(eq(configPolicyMonitors.featureLinkId, linkId));
      const inlineSettings: Record<string, unknown> = { ...inline, items: [] };
      delete inlineSettings.checkIntervalSeconds;
      if (settings) inlineSettings.checkIntervalSeconds = settings.checkIntervalSeconds;
      const [updated] = await tx.update(configPolicyFeatureLinks).set({
        inlineSettings,
        updatedAt: new Date(),
      }).where(predicate).returning();
      return updated ? { ...updated, kept: true as const, reason } : null;
    }

    // Emptied or deleted, a policy's own automation or compliance link stops
    // shadowing the next policy in line on its devices: code that policy runs
    // starts running there. (A parent's link of the type takes over instead;
    // that is judged below.)
    // A link kept for its retired history (below) still hides a parent's link
    // of the type, so the parent does not take it over.
    const keptForRetiredHistory = await featureLinkHasRetiredHistory(linkId, tx);
    await assertCodeHandoffAllowed(
      tx,
      configPolicyId,
      { scopes: 'all', featureType: existing.featureType, ownLinkKept: keptForRetiredHistory },
      options.codeAuthority,
    );

    // D11/D29: deleting the owner would cascade away retired source rows and
    // leave conversion provenance dangling. Keep it as an empty live feature.
    if (keptForRetiredHistory) {
      await deleteNormalizedRows(linkId, existing.featureType as ConfigFeatureType, tx);
      const inlineSettings = existing.featureType === 'monitoring'
        ? { ...(existing.inlineSettings as Record<string, unknown> ?? {}), watches: [] }
        : { items: [] };
      await tx.update(configPolicyFeatureLinks).set({ inlineSettings, updatedAt: new Date() }).where(predicate);
      return { ...existing, inlineSettings, kept: true as const, reason: 'retired_history' as const };
    }
    // With the link gone, a child's devices follow its parent's link of the
    // same type: code that link runs needs the authority authoring it needs.
    await assertInheritedCodeAllowed(tx, configPolicyId, existing.featureType, options.codeAuthority);
    const [deleted] = await tx.delete(configPolicyFeatureLinks).where(predicate).returning();
    // The policy can now follow its parent's link of the type. No row of its own
    // is left to say since when, and an occurrence from before the change must
    // not be caught up (services/scheduleLookback.ts).
    if (deleted) await noteConfigPolicyChanged(tx, [configPolicyId]);
    return deleted ? { ...deleted, kept: false as const } : null;
  });
}

export async function listFeatureLinks(configPolicyId: string, executor: DbExecutor = db) {
  const links = await executor
    .select()
    .from(configPolicyFeatureLinks)
    .where(and(
      eq(configPolicyFeatureLinks.configPolicyId, configPolicyId),
      // Preserve retired rows for history without exposing them as active links.
      notInArray(configPolicyFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
    ));

  // Owner of this policy — needed to verify a security link's stored
  // auto-quarantine authority for the `autoQuarantineApproval` read field.
  const owner = links.some((link) => link.featureType === 'security')
    ? (await executor
        .select({ orgId: configurationPolicies.orgId, partnerId: configurationPolicies.partnerId })
        .from(configurationPolicies)
        .where(eq(configurationPolicies.id, configPolicyId))
        .limit(1))[0] ?? { orgId: null, partnerId: null }
    : { orgId: null, partnerId: null };

  // Assemble inlineSettings from normalized tables for each link
  const enriched = await Promise.all(
    links.map(async (link) => {
      const featureType = link.featureType as ConfigFeatureType;
      const assembled = await assembleInlineSettings(featureType, link.id, executor);
      let effectiveInlineSettings: unknown;
      if (featureType === 'patch') {
        // Every patch setting has a column on config_policy_patch_settings, so
        // the normalized row wins outright; the link JSONB is the fallback for
        // a link with no row. Malformed stored JSON must not throw: it falls
        // back to schema defaults via tryNormalizePatchInlineSettings.
        effectiveInlineSettings = assembled
          ? normalizePatchInlineSettings(assembled)
          : tryNormalizePatchInlineSettings(link.inlineSettings).settings;
      } else if (featureType === 'remote_access' && assembled) {
        // The normalized row (config_policy_remote_access_settings) holds ONLY
        // the session-consent fields (#1694); the capability toggles the
        // RemoteAccessTab edits (webrtcDesktop, vncRelay, clipboard*, proxy,
        // limits) live ONLY in the feature link's JSONB mirror. Merge the two
        // (normalized consent row wins) so reads don't hide the capability
        // settings — otherwise the tab renders defaults and the next save
        // writes those defaults back over the real values (#2320).
        const mirror =
          link.inlineSettings && typeof link.inlineSettings === 'object' && !Array.isArray(link.inlineSettings)
            ? (link.inlineSettings as Record<string, unknown>)
            : {};
        effectiveInlineSettings = { ...mirror, ...(assembled as Record<string, unknown>) };
      } else {
        effectiveInlineSettings = assembled ?? link.inlineSettings;
      }
      const autoQuarantineApproval = describeQuarantineApproval(link, owner);
      return {
        // The raw authority envelope never leaves the API.
        ...withoutFeatureLinkAuthority(link),
        // Prefer assembled normalized data; fall back to stored JSONB
        inlineSettings: effectiveInlineSettings,
        // security links only: 'reapproval_required' = auto-quarantine is on but
        // has no valid stored authority, so scans run detect-only.
        ...(autoQuarantineApproval
          ? {
              autoQuarantineApproval: autoQuarantineApproval.status,
              autoQuarantineApprovalReason: autoQuarantineApproval.reason,
            }
          : {}),
      };
    })
  );

  return enriched;
}

// ============================================
// Assignments
// ============================================

export async function assignPolicy(
  configPolicyId: string,
  level: ConfigAssignmentLevel,
  targetId: string,
  priority: number = 0,
  userId: string | null,
  roleFilter?: string[],
  osFilter?: string[],
  executor: DbExecutor = db,
  options: PolicyInEffectOptions = {},
) {
  // An added assignment is how a policy reaches devices: code it runs needs
  // the authority authoring that code needs.
  await assertConfigPolicyCodeInEffectAllowed(executor, configPolicyId, options.codeAuthority);
  // So are PAM settings it carries (configPolicyPamLink.ts).
  await assertPamInEffectChangeAuthorized(executor, configPolicyId, options.codeAuthority);

  // ON CONFLICT DO NOTHING instead of catch-and-map: callers run inside the
  // withDbAccessContext transaction, and postgres.js re-throws a raised unique
  // violation at commit time even after it's caught by the caller, turning a
  // mapped 409 back into a raw 500 (see createCatalogItem in catalogService.ts).
  // `config_assignments_unique` (config_policy_id, level, target_id) is the
  // only non-PK unique constraint on this table, so a bare onConflictDoNothing
  // only ever suppresses that duplicate-assignment case. Callers must treat a
  // null return as "already assigned".
  const [assignment] = await executor
    .insert(configPolicyAssignments)
    .values({
      configPolicyId,
      level,
      targetId,
      priority,
      roleFilter: roleFilter?.length ? roleFilter : null,
      osFilter: osFilter?.length ? osFilter : null,
      assignedBy: userId,
    })
    .onConflictDoNothing()
    .returning();
  // A new assignment can take precedence over the one a device followed until
  // now; alerts raised by rules the device no longer follows close.
  if (assignment) {
    scheduleComplianceAlertReconcile({ configPolicyId }, 'assignment-add');
    scheduleOemPolicySideRefresh({ configPolicyId, onlyIfOemLinked: true }, 'assignment-add');
    schedulePatchComplianceMarks({ kind: 'policy', configPolicyId, onlyIfPatchLinked: true });
    // A new assignment brings a linked peripheral policy to the target's devices (#9619).
    schedulePeripheralLinkReconcile({ configPolicyId, assignments: [{ level, targetId }] }, 'assignment-add');
  }
  return assignment ?? null;
}

/** Filters compare as sets; `[]` and null both mean "no filter", as `assignPolicy` stores them. */
function normalizeAssignmentFilter(filter: readonly string[] | null | undefined): string[] | null {
  return filter?.length ? [...filter] : null;
}

/** A filter widens when it is dropped, or gains a value it did not allow (null = every device). */
function assignmentFilterWidens(before: readonly string[] | null, after: readonly string[] | null): boolean {
  if (before === null) return false;
  if (after === null) return true;
  return after.some((value) => !before.includes(value));
}

function sameAssignmentFilter(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  const sortedB = [...b].sort();
  return [...a].sort().every((value, index) => value === sortedB[index]);
}

/**
 * Edit one assignment's priority and filters in place (#12466, plan W02b G2).
 * The row is matched on (id, policy), so a row of another policy is never
 * touched, and level, target and policy never change. An omitted field is left
 * as it is; a null or empty filter means every device, as in `assignPolicy`.
 *
 * Returns null only when no such row exists on this policy (or it vanished
 * before the write). Otherwise `changed` says whether THIS call wrote: a row
 * whose values already match is returned as it is (`changed: false`), with no
 * write and no reconcile. The comparison runs against the row read here, in the
 * caller's transaction, so a caller audits on `changed` rather than on an
 * earlier snapshot of its own. When a column changed it schedules the same
 * three reconciles as `assignPolicy`: priority and filters decide which policy
 * a device follows.
 */
export async function updateAssignment(
  assignmentId: string,
  configPolicyId: string,
  patch: { priority?: number; roleFilter?: string[] | null; osFilter?: string[] | null },
  executor: DbExecutor = db,
  options: PolicyInEffectOptions = {},
): Promise<{ assignment: typeof configPolicyAssignments.$inferSelect; changed: boolean } | null> {
  const match = and(
    eq(configPolicyAssignments.id, assignmentId),
    eq(configPolicyAssignments.configPolicyId, configPolicyId),
  );
  await lockConfigPolicies(executor, [configPolicyId]);
  // Under a row lock (the caller's transaction): the priority and filters
  // compared below decide which check applies, so a concurrent edit of the
  // same row waits until this write lands instead of changing them in between.
  const [existing] = await executor.select().from(configPolicyAssignments).where(match).limit(1).for('update');
  if (!existing) return null;

  const changes: { priority?: number; roleFilter?: string[] | null; osFilter?: string[] | null } = {};
  if (patch.priority !== undefined && patch.priority !== existing.priority) changes.priority = patch.priority;
  if (patch.roleFilter !== undefined) {
    const roleFilter = normalizeAssignmentFilter(patch.roleFilter);
    if (!sameAssignmentFilter(roleFilter, existing.roleFilter ?? null)) changes.roleFilter = roleFilter;
  }
  if (patch.osFilter !== undefined) {
    const osFilter = normalizeAssignmentFilter(patch.osFilter);
    if (!sameAssignmentFilter(osFilter, existing.osFilter ?? null)) changes.osFilter = osFilter;
  }
  if (Object.keys(changes).length === 0) return { assignment: existing, changed: false };

  // For a policy carrying PAM settings any change is gated, narrowing too:
  // precedence decides which policy's settings a device follows.
  await assertPamInEffectChangeAuthorized(executor, configPolicyId, options.codeAuthority);

  // Raising precedence (a lower number wins) or widening a filter lets the
  // policy win on devices it did not before. Lowering precedence or narrowing
  // a filter takes it away, handing those devices to the next policy in line,
  // whose code then starts running there (configPolicyCodeAuthoring.ts). A
  // precedence change only reorders the assignments at the same rank: the same
  // target, and for a device group the member devices' other groups.
  const widens = (changes.priority !== undefined && changes.priority < existing.priority)
    || (changes.roleFilter !== undefined && assignmentFilterWidens(existing.roleFilter ?? null, changes.roleFilter))
    || (changes.osFilter !== undefined && assignmentFilterWidens(existing.osFilter ?? null, changes.osFilter));
  if (widens) await assertConfigPolicyCodeInEffectAllowed(executor, configPolicyId, options.codeAuthority);
  const narrowsFilter = (changes.roleFilter !== undefined && assignmentFilterWidens(changes.roleFilter, existing.roleFilter ?? null))
    || (changes.osFilter !== undefined && assignmentFilterWidens(changes.osFilter, existing.osFilter ?? null));
  const lowersPrecedence = changes.priority !== undefined && changes.priority > existing.priority;
  if (narrowsFilter || lowersPrecedence) {
    await assertCodeHandoffAllowed(executor, configPolicyId, {
      scopes: [{
        level: existing.level,
        targetId: existing.targetId,
        priority: existing.priority,
        // The filters as stored: the devices a narrowing leaves are among them.
        roleFilter: existing.roleFilter ?? null,
        osFilter: existing.osFilter ?? null,
      }],
      sameTargetOnly: !narrowsFilter,
    }, options.codeAuthority);
  }

  const [updated] = await executor.update(configPolicyAssignments).set(changes).where(match).returning();
  if (!updated) return null;
  await noteConfigPolicyChanged(executor, [configPolicyId]);
  scheduleComplianceAlertReconcile({ configPolicyId }, 'assignment-update');
  scheduleOemPolicySideRefresh({ configPolicyId, onlyIfOemLinked: true }, 'assignment-update');
  schedulePatchComplianceMarks({ kind: 'policy', configPolicyId, onlyIfPatchLinked: true });
  schedulePeripheralLinkReconcile(
    { configPolicyId, assignments: [{ level: updated.level, targetId: updated.targetId }] },
    'assignment-update',
  );
  return { assignment: updated, changed: true };
}

export async function validateAssignmentTarget(
  policyOwner: { orgId: string | null; partnerId: string | null },
  level: ConfigAssignmentLevel,
  targetId: string
): Promise<AssignmentTargetValidation> {
  const policyOrgId = policyOwner.orgId;

  // Partner-owned policies (#1724, #2280) are reusable libraries: a partner-level
  // assignment applies them to ALL orgs, and org/site/group/device assignments
  // apply them to a chosen subset. Every non-partner target must resolve to an org
  // owned by THIS partner (organizations.partner_id) — cross-partner targets are
  // rejected here (defense-in-depth; RLS is the real backstop).
  if (policyOwner.partnerId) {
    const partnerId = policyOwner.partnerId;
    switch (level) {
      case 'partner':
        return targetId === partnerId
          ? { valid: true }
          : { valid: false, error: 'A partner-wide policy can only target its own partner' };

      case 'organization': {
        const [org] = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(and(eq(organizations.id, targetId), eq(organizations.partnerId, partnerId)))
          .limit(1);
        return org
          ? { valid: true }
          : { valid: false, error: 'Target organization is not in this partner' };
      }

      case 'site': {
        const [site] = await db
          .select({ id: sites.id })
          .from(sites)
          .innerJoin(organizations, eq(sites.orgId, organizations.id))
          .where(and(eq(sites.id, targetId), eq(organizations.partnerId, partnerId)))
          .limit(1);
        return site
          ? { valid: true }
          : { valid: false, error: 'Target site is not in this partner' };
      }

      case 'device_group': {
        const [group] = await db
          .select({ id: deviceGroups.id })
          .from(deviceGroups)
          .leftJoin(organizations, eq(deviceGroups.orgId, organizations.id))
          .where(and(eq(deviceGroups.id, targetId), or(
            eq(organizations.partnerId, partnerId),
            and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)),
          )))
          .limit(1);
        return group
          ? { valid: true }
          : { valid: false, error: 'Target device group is not in this partner' };
      }

      case 'device': {
        const [device] = await db
          .select({ id: devices.id })
          .from(devices)
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .where(and(eq(devices.id, targetId), eq(organizations.partnerId, partnerId)))
          .limit(1);
        return device
          ? { valid: true }
          : { valid: false, error: 'Target device is not in this partner' };
      }

      default:
        return { valid: false, error: 'Unsupported assignment target level' };
    }
  }

  // Org-owned policies: org_id is guaranteed non-null by the ownership CHECK.
  if (!policyOrgId) {
    return { valid: false, error: 'Policy has no owning organization' };
  }

  switch (level) {
    case 'organization': {
      if (targetId !== policyOrgId) {
        return { valid: false, error: 'Configuration policies can only be assigned within their owning organization' };
      }

      const [org] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, policyOrgId))
        .limit(1);
      return org
        ? { valid: true }
        : { valid: false, error: 'Policy organization not found' };
    }

    case 'site': {
      const [site] = await db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, targetId), eq(sites.orgId, policyOrgId)))
        .limit(1);
      return site
        ? { valid: true }
        : { valid: false, error: 'Site target not found in the policy organization' };
    }

    case 'device_group': {
      const [group] = await db
        .select({ id: deviceGroups.id })
        .from(deviceGroups)
        .where(and(eq(deviceGroups.id, targetId), eq(deviceGroups.orgId, policyOrgId)))
        .limit(1);
      if (group) return { valid: true };
      if ((await findPartnerOwnedGroupIds([targetId])).length > 0) {
        return {
          valid: false,
          error: 'Partner-wide device groups can only be targeted by partner-wide policies',
          code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
          status: 400,
        };
      }
      return { valid: false, error: 'Device group target not found in the policy organization' };
    }

    case 'device': {
      const [device] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, targetId), eq(devices.orgId, policyOrgId)))
        .limit(1);
      return device
        ? { valid: true }
        : { valid: false, error: 'Device target not found in the policy organization' };
    }

    case 'partner': {
      // An org-owned policy assigned at the partner level is a footgun: it
      // *looks* partner-wide but resolution still clamps it to its single
      // owning org (org_id = device.orgId), so it silently reaches only that
      // one org. True cross-org propagation requires a partner-OWNED policy
      // (created via the "Partner library" scope). Reject it outright rather
      // than let it masquerade as fleet-wide (#1724 follow-up).
      return {
        valid: false,
        error: 'Only partner-wide policies can be assigned at the Partner level. This policy is owned by a single organization — assign it at the organization, site, group, or device level instead.',
      };
    }

    default:
      return { valid: false, error: 'Unsupported assignment target level' };
  }
}

/**
 * Site-axis (SR5-07) authorization for a policy assignment target. This is a
 * SEPARATE concern from `validateAssignmentTarget`, which only proves the target
 * belongs to the policy's owning org/partner. `authorizeAssignmentTarget` proves
 * the CALLER is permitted to touch the target under their site allowlist —
 * Postgres RLS does NOT enforce the site sub-axis, so it must be checked here.
 *
 * No-op (allow) for an unrestricted caller (`allowedSiteIds` undefined). For a
 * site-restricted caller it fails closed:
 *  - organization/partner targets are denied outright — a site-scoped tech
 *    cannot push a policy across a whole org or partner.
 *  - site targets must be in the caller's site allowlist.
 *  - device_group / device targets are resolved to their site and checked with
 *    `canAccessSite` (a group/device with no site, or an unknown id, is denied).
 *
 * Callable at assignment time (create) AND re-checked at removal time using the
 * stored assignment's level/targetId so a later site-restriction change can't be
 * bypassed by deleting an assignment created earlier.
 */
export async function authorizeAssignmentTarget(
  auth: AuthContext,
  level: ConfigAssignmentLevel,
  targetId: string
): Promise<AssignmentTargetValidation> {
  // Exact-device axis (#6096 #6). INDEPENDENT of the site axis: a device-bound
  // agent run pins `allowedDeviceIds` alongside its site, and a device-LESS
  // analysis run pins `allowedDeviceIds` with NO `allowedSiteIds` — which the
  // old `!auth.allowedSiteIds` early return read as unrestricted.
  const allowedDevices = auth.allowedDeviceIds ? new Set(auth.allowedDeviceIds) : null;
  const siteRestricted = !!(auth.allowedSiteIds && auth.canAccessSite);
  // Unrestricted caller (partner/system scope, or org user with no site
  // restriction) — org/partner ownership is already enforced elsewhere.
  if (!siteRestricted && !allowedDevices) return { valid: true };
  const canAccessSite = siteRestricted ? auth.canAccessSite! : () => true;
  const deviceScopeError = {
    valid: false as const,
    error: 'Your access is restricted to specific devices — this assignment target reaches devices outside it.',
  };

  switch (level) {
    case 'partner':
    case 'organization':
      return {
        valid: false,
        error: 'Your access is restricted to specific sites — you cannot assign a policy at the organization or partner level.',
      };

    case 'site':
      // A site assignment fans out to every device at the site, which a
      // device-restricted caller by definition does not cover.
      if (allowedDevices) return deviceScopeError;
      return canAccessSite(targetId)
        ? { valid: true }
        : { valid: false, error: 'Target site is outside your site access' };

    case 'device_group': {
      const [group] = await db
        .select({ siteId: deviceGroups.siteId })
        .from(deviceGroups)
        .where(eq(deviceGroups.id, targetId))
        .limit(1);
      // Unknown group, or a group with no single site (org-wide), is denied for a
      // site-restricted caller (fail closed).
      if (!group || !canAccessSite(group.siteId)) {
        return { valid: false, error: 'Target device group is outside your site access' };
      }
      if (allowedDevices) {
        // The group is the assignment target, but the devices BENEATH it are
        // what the policy actually reaches — every member must be in scope.
        // The group's stored members, unjudged, from the shared member reader.
        const members = (await storedDeviceIdsForGroups([targetId])).get(targetId) ?? [];
        // An EMPTY group makes `some` vacuously false (#6096 I8) — that is not
        // "every member is in scope", it is "the target's reach is unknown and
        // unbounded": membership is reconciled asynchronously (dynamic groups)
        // and the assignment survives the next device joining. Fail closed.
        if (members.length === 0
          || members.some((deviceId) => !allowedDevices.has(deviceId))) return deviceScopeError;
      }
      return { valid: true };
    }

    case 'device': {
      if (allowedDevices && !allowedDevices.has(targetId)) return deviceScopeError;
      const [device] = await db
        .select({ siteId: devices.siteId })
        .from(devices)
        .where(eq(devices.id, targetId))
        .limit(1);
      return device && canAccessSite(device.siteId)
        ? { valid: true }
        : { valid: false, error: 'Target device is outside your site access' };
    }

    default:
      return { valid: false, error: 'Unsupported assignment target level' };
  }
}

/** Key for {@link authorizeAssignmentTargets} results: `${level}:${targetId}`. */
export function assignmentTargetKey(level: ConfigAssignmentLevel, targetId: string): string {
  return `${level}:${targetId}`;
}

/**
 * Set-based {@link authorizeAssignmentTarget} for read models that check many
 * targets at once (the policy list's applies-to summary, #12306). Same rules,
 * same fail-closed outcomes, keyed by {@link assignmentTargetKey}; but at most
 * three statements however many targets are passed (device sites, device-group
 * sites, device-group membership), and none for an unrestricted caller.
 *
 * KEEP IN LOCKSTEP with `authorizeAssignmentTarget` above: a rule changed there
 * must change here. configPolicyAppliesToSummary.integration.test.ts checks the
 * two agree on real rows.
 */
export async function authorizeAssignmentTargets(
  auth: AuthContext,
  targets: ReadonlyArray<{ level: ConfigAssignmentLevel; targetId: string }>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  if (targets.length === 0) return result;

  const allowedDevices = auth.allowedDeviceIds ? new Set(auth.allowedDeviceIds) : null;
  const siteRestricted = !!(auth.allowedSiteIds && auth.canAccessSite);
  if (!siteRestricted && !allowedDevices) {
    for (const t of targets) result.set(assignmentTargetKey(t.level, t.targetId), true);
    return result;
  }
  const canAccessSite = siteRestricted ? auth.canAccessSite! : () => true;

  const groupIds = new Set<string>();
  const deviceIds = new Set<string>();
  for (const t of targets) {
    const key = assignmentTargetKey(t.level, t.targetId);
    if (result.has(key)) continue;
    switch (t.level) {
      case 'site':
        result.set(key, !allowedDevices && canAccessSite(t.targetId));
        break;
      case 'device_group':
        groupIds.add(t.targetId);
        break;
      case 'device':
        if (allowedDevices && !allowedDevices.has(t.targetId)) result.set(key, false);
        else deviceIds.add(t.targetId);
        break;
      // 'partner', 'organization', and anything unknown: denied, no query.
      default:
        result.set(key, false);
    }
  }

  if (groupIds.size > 0) {
    const ids = [...groupIds];
    const groups = await db
      .select({ id: deviceGroups.id, siteId: deviceGroups.siteId })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, ids));
    // Unknown (or not legible) group, or one with no single site: denied.
    const siteOk = new Set(groups.filter((g) => canAccessSite(g.siteId)).map((g) => g.id));
    let membersInScope: Set<string> | null = null;
    if (allowedDevices && siteOk.size > 0) {
      // Every member must be in scope, and an EMPTY group is denied (#6096 I8).
      // The groups' stored members, unjudged, from the shared member reader.
      const members = await storedDeviceIdsForGroups([...siteOk]);
      membersInScope = new Set(
        [...members]
          .filter(([, deviceIds]) => deviceIds.length > 0 && deviceIds.every((deviceId) => allowedDevices.has(deviceId)))
          .map(([groupId]) => groupId),
      );
    }
    for (const id of ids) {
      const ok = siteOk.has(id) && (membersInScope === null || membersInScope.has(id));
      result.set(assignmentTargetKey('device_group', id), ok);
    }
  }

  if (deviceIds.size > 0) {
    const ids = [...deviceIds];
    const rows = await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(inArray(devices.id, ids));
    const ok = new Set(rows.filter((d) => canAccessSite(d.siteId)).map((d) => d.id));
    for (const id of ids) result.set(assignmentTargetKey('device', id), ok.has(id));
  }

  return result;
}

/**
 * Fetch a single assignment's identity (level + targetId) scoped to its policy.
 * Used by the REST delete route to re-run the site-axis check against the
 * stored target before removing the row.
 */
export async function getAssignment(assignmentId: string, configPolicyId: string) {
  const [row] = await db
    .select({
      id: configPolicyAssignments.id,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
    })
    .from(configPolicyAssignments)
    .where(
      and(
        eq(configPolicyAssignments.id, assignmentId),
        eq(configPolicyAssignments.configPolicyId, configPolicyId)
      )
    )
    .limit(1);
  return row ?? null;
}

/**
 * The stored rows among `assignmentIds` that belong to `configPolicyId`, in one
 * statement. The staged Apply reads every update and remove target this way
 * before it re-runs the site-axis check on them; an id of another policy is
 * simply absent.
 */
export async function getAssignments(assignmentIds: readonly string[], configPolicyId: string) {
  if (assignmentIds.length === 0) return [];
  return db
    .select({
      id: configPolicyAssignments.id,
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .where(
      and(
        inArray(configPolicyAssignments.id, [...assignmentIds]),
        eq(configPolicyAssignments.configPolicyId, configPolicyId)
      )
    );
}

export async function unassignPolicy(assignmentId: string, configPolicyId: string, options: PolicyInEffectOptions = {}) {
  await lockConfigPolicies(db, [configPolicyId]);
  // Removing an assignment of a policy that carries PAM settings hands its
  // devices to the next policy's settings or the organization's fallback.
  await assertPamInEffectChangeAuthorized(db, configPolicyId, options.codeAuthority);
  // It also hands them to the next policy in line, whose code then starts
  // running there (configPolicyCodeAuthoring.ts).
  const match = and(
    eq(configPolicyAssignments.id, assignmentId),
    eq(configPolicyAssignments.configPolicyId, configPolicyId),
  );
  const [existing] = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      priority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .where(match)
    .limit(1);
  if (existing) await assertCodeHandoffAllowed(db, configPolicyId, { scopes: [existing] }, options.codeAuthority);
  const [deleted] = await db
    .delete(configPolicyAssignments)
    .where(match)
    .returning();
  if (deleted) {
    await noteConfigPolicyChanged(db, [configPolicyId]);
    scheduleComplianceAlertReconcile({ configPolicyId }, 'assignment-remove');
    scheduleOemPolicySideRefresh({ configPolicyId, onlyIfOemLinked: true }, 'assignment-remove');
    schedulePatchComplianceMarks({ kind: 'policy', configPolicyId, onlyIfPatchLinked: true });
    schedulePeripheralLinkReconcile(
      { configPolicyId, assignments: [{ level: deleted.level, targetId: deleted.targetId }] },
      'assignment-remove',
    );
  }
  return deleted ?? null;
}

export async function listAssignments(configPolicyId: string) {
  return db
    .select()
    .from(configPolicyAssignments)
    .where(eq(configPolicyAssignments.configPolicyId, configPolicyId))
    .orderBy(configPolicyAssignments.level, configPolicyAssignments.priority);
}

export async function listAssignmentsForTarget(level: ConfigAssignmentLevel, targetId: string) {
  return db
    .select({
      assignment: configPolicyAssignments,
      policyName: configurationPolicies.name,
      policyStatus: configurationPolicies.status,
      policyOrgId: configurationPolicies.orgId,
      policyPartnerId: configurationPolicies.partnerId,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .where(
      and(
        eq(configPolicyAssignments.level, level),
        eq(configPolicyAssignments.targetId, targetId)
      )
    )
    .orderBy(configPolicyAssignments.priority);
}

// ============================================
// Resolution — "closest wins" algorithm
// ============================================

async function resolveEffectiveConfigWithExecutor(
  executor: DbExecutor,
  deviceId: string,
  auth: AuthContext,
  opts?: { includeBaseline?: boolean }
): Promise<EffectiveConfiguration | null> {
  // 1. Load device
  const deviceConditions: SQL[] = [eq(devices.id, deviceId)];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) deviceConditions.push(orgCond);

  const [device] = await executor.select().from(devices).where(and(...deviceConditions)).limit(1);
  if (!device) return null;

  // 2. Load org for partnerId
  const [orgRow] = await executor
    .select({ partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations)
    .where(eq(organizations.id, device.orgId))
    .limit(1);
  // A device parked in its partner's holding org resolves no partner-level or
  // partner-wide configuration: it is not managed until it is assigned.
  const org = orgRow && isUnassignedPoolOrgType(orgRow.type)
    ? { partnerId: null as string | null }
    : orgRow;

  // 3. Load the device's groups through the shared execution member reader
  // (#13824), in this executor (a transaction on the preview path). It returns
  // the groups the device is a stored member of, the groups whose assignments
  // may grant it a capability, and the refused ones, judged on this device's
  // own rows. `device.id` is the stored id: the reader matches its rows to the
  // device by that exact value.
  const { storedGroupIds, executionGroupIds, refusedGroups, notAdmittedGroupIds } = await executionGroupsForDevice(device.id, { scope: 'device', executor });

  // Field-provenance tiering — a device_group-level
  // config-policy assignment can name a dynamic group whose rules key on an
  // execution-refused agent-reported field (hostname, tags, deviceRole,
  // custom.*, ...). Membership itself is left alone (this device really is a
  // member per the materialized device_group_memberships row).
  //
  // What is gated by field provenance is NOT "any assignment from this
  // group" — it is only assignments for EXECUTION_GATED feature types
  // (installs/deploys software, runs automations/scripts, elevates
  // privilege, grants remote access, delivers a credential). A PROTECTIVE
  // feature type (hardening, DNS/firewall posture, peripheral control,
  // monitoring, compliance/vulnerability/sensitive-data scanning, ...) only
  // restricts or detects on the device it applies to, so dropping it because
  // the group's rules happen to reference an agent-reported field would
  // silently turn a real protection OFF for a device that never asked to be
  // excluded — an unsafe-by-default "not enforced" failure mode. Both
  // classifications therefore still query the full raw membership set below;
  // only the execution-gated rows sourced from a refused group are dropped,
  // after the query, once each row's own featureType is known (see the
  // filter after `sorted` is computed).
  // The audit event for these groups is written after the query (step 5b), so
  // it can name each policy and feature the gating held back.
  //
  // Which group a row may come from follows the feature (C5): a PROTECTIVE
  // row restricts, so it matches every group the device is a stored member
  // of (`storedGroupIds`); an EXECUTION_GATED row grants a capability, so it
  // applies only from a group in `executionGroupIds`. Every stored group is
  // either an execution group or refused, so a gated row from a stored group
  // that is not an execution group is exactly one from a refused group.
  const groupKey = (id: string) => id.toLowerCase();
  const storedGroups = new Set(storedGroupIds.map(groupKey));
  const executionGroups = new Set(executionGroupIds.map(groupKey));
  const notAdmittedGroups = new Set(notAdmittedGroupIds.map(groupKey));
  const assignmentGroupIds = [...new Map([...storedGroupIds, ...executionGroupIds].map((id) => [groupKey(id), id])).values()];

  // 4. Build target match conditions. Every group the device is really a
  // member of (and every execution group) is included here — see the
  // field-provenance tiering note above for why the protective/execution-gated
  // split cannot be applied at this stage.
  const targetConditions: SQL[] = [];
  targetConditions.push(
    and(
      eq(configPolicyAssignments.level, 'device'),
      eq(configPolicyAssignments.targetId, deviceId)
    )!
  );
  if (assignmentGroupIds.length > 0) {
    targetConditions.push(
      and(
        eq(configPolicyAssignments.level, 'device_group'),
        inArray(configPolicyAssignments.targetId, assignmentGroupIds)
      )!
    );
  }
  targetConditions.push(
    and(
      eq(configPolicyAssignments.level, 'site'),
      eq(configPolicyAssignments.targetId, device.siteId)
    )!
  );
  targetConditions.push(
    and(
      eq(configPolicyAssignments.level, 'organization'),
      eq(configPolicyAssignments.targetId, device.orgId)
    )!
  );
  if (org?.partnerId) {
    targetConditions.push(
      and(
        eq(configPolicyAssignments.level, 'partner'),
        eq(configPolicyAssignments.targetId, org.partnerId)
      )!
    );
  }

  // 5. Single query: assignments → policies (active) → feature links.
  //
  // Wrapped in the partner-wide visibility escape (#3493). The dual-axis
  // ownership predicate below is only the APP layer; RLS is stricter. Every
  // org-scoped caller — and that is who opens the device's Effective
  // Configuration tab — carries `accessiblePartnerIds: []`, so
  // `breeze_has_partner_access(cp.partner_id)` is false and Postgres silently
  // drops every partner-owned row. The predicate then looks correct while the
  // join returns ZERO partner-wide policies, which is exactly the "partner-wide
  // policy never reaches the device" symptom.
  //
  // The SAME-CONNECTION widening is required here, not a system-context escape:
  // `executor` is a transaction on the preview/diff path, and a system escape
  // would run on a different connection that cannot see that transaction's
  // uncommitted proposed assignments. `org.partnerId` was read one step above
  // under the CALLER's own RLS context, so this widens by exactly the device's
  // own partner and nothing else. Steps 1-3 stay in the caller's context on
  // purpose — they are the tenancy boundary.
  //
  // #4673 W03 note: the `*_partner_wide_select` branches would now cover this
  // read on their own for callers whose context carries `currentPartnerId`.
  // The widening is kept because it is not equivalent — it also admits
  // partner-AXIS rows, and it is what makes the contract hold for a
  // hand-built context that omits `currentPartnerId`. Retiring it is a
  // separate, reviewable change.
  const { rows, inheritedPolicyNames } = await withDevicePartnerPolicyVisibility(
    executor,
    org?.partnerId ?? null,
    async (ex) => {
    const linkRows = await ex
    .select({
      assignmentId: configPolicyAssignments.id,
      assignmentLevel: configPolicyAssignments.level,
      assignmentTargetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      assignmentCreatedAt: configPolicyAssignments.createdAt,
      policyId: configurationPolicies.id,
      policyName: configurationPolicies.name,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      featureType: configPolicyEffectiveFeatureLinks.featureType,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      inherited: configPolicyEffectiveFeatureLinks.inherited,
      linkSourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
      // Org-owned policies for this device's org, OR partner-owned policies
      // (org_id NULL) for this device's partner (#1724).
      org?.partnerId
        ? sql`(${configurationPolicies.orgId} = ${device.orgId} OR (${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${org.partnerId}))`
        : eq(configurationPolicies.orgId, device.orgId)
    ))
    // Effective links (#5080): the policy's own rows PLUS its parent's rows for
    // feature types it does not override. Same join shape as the base table.
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
    )
    .where(and(
      sql`(${sql.join(targetConditions, sql` OR `)})`,
      notInArray(configPolicyEffectiveFeatureLinks.featureType, [...RETIRED_CONFIG_FEATURE_TYPES]),
      // Apply the optional role/os device-type filter (#1724). A NULL filter
      // matches all; a set filter gates the assignment to matching devices.
      ...buildRoleOsFilterConditions(device),
    ))
      .orderBy(configPolicyAssignments.level, configPolicyAssignments.priority, configPolicyAssignments.createdAt);

    // Name the AUTHORING policy for provenance (#5080). A separate lookup rather
    // than a join: it runs only when something is actually inherited, keeps the
    // hot resolver join at the shape it has always had, and — the reason it is
    // NOT an inner join — a parent whose POLICY row this caller cannot see must
    // still deliver its LINK. Link visibility (config_policy_feature_links, which
    // carries a partner-wide SELECT branch) and policy-row visibility are
    // separate RLS decisions; joining them would let the narrower one silently
    // drop an inherited feature, which is a config-delivery hole, not a display
    // bug. A missing name degrades to null and the feature still resolves.
    // It runs inside this widened scope because a partner-wide parent is exactly
    // the case an org-scoped context cannot otherwise see.
    const inheritedIds = [
      ...new Set(linkRows.filter((r) => r.inherited).map((r) => r.linkSourcePolicyId)),
    ];
    const nameRows = inheritedIds.length
      ? await ex
          .select({ id: configurationPolicies.id, name: configurationPolicies.name })
          .from(configurationPolicies)
          .where(inArray(configurationPolicies.id, inheritedIds))
      : [];

    return {
      rows: linkRows,
      inheritedPolicyNames: new Map(nameRows.map((r) => [r.id, r.name])),
    };
    },
  );

  // 5b. Sort by level priority (device=5 first), then priority ASC, then
  // createdAt ASC. Sorted BEFORE the gating below so the gating can tell which
  // row would have won.
  rows.sort((a, b) => {
    const levelDiff = (LEVEL_PRIORITY[b.assignmentLevel as ConfigAssignmentLevel] ?? 0) -
                      (LEVEL_PRIORITY[a.assignmentLevel as ConfigAssignmentLevel] ?? 0);
    if (levelDiff !== 0) return levelDiff;
    const priDiff = a.assignmentPriority - b.assignmentPriority;
    if (priDiff !== 0) return priDiff;
    return a.assignmentCreatedAt.getTime() - b.assignmentCreatedAt.getTime();
  });

  const toResolvedFeature = (row: (typeof rows)[number]): ResolvedFeature => {
    const ft = row.featureType as ConfigFeatureType;
    return {
      featureType: ft,
      featurePolicyId: row.featurePolicyId,
      inlineSettings: row.inlineSettings,
      sourceLevel: row.assignmentLevel as ConfigAssignmentLevel,
      sourceTargetId: row.assignmentTargetId,
      sourcePolicyId: row.policyId,
      sourcePolicyName: row.policyName,
      sourcePriority: row.assignmentPriority,
      inheritedFromPolicyId: row.inherited ? row.linkSourcePolicyId : null,
      inheritedFromPolicyName: row.inherited
        ? inheritedPolicyNames.get(row.linkSourcePolicyId) ?? null
        : null,
      ...(ft === 'security_agents' ? { featureLinkId: row.featureLinkId, managedSoftwarePolicyId: null } : {}),
    };
  };

  // 6. Hold back the EXECUTION_GATED rows sourced from a refused device_group
  // — see the field-provenance tiering note above the target-condition build. A row's own
  // featureType is only known once the assignment/feature-link join has come
  // back, which is why this happens here rather than by excluding the group
  // from `targetConditions` entirely.
  //
  // For a restrict-only type (remote_access) the held-back row is not simply
  // dropped: its absence would widen the device (the next assignment or the
  // all-allowing baseline takes over). When it is the row that would have won,
  // it is returned in `restrictOnlyFeatures` for the feature's consumer to
  // apply as a restriction on top of the winner. A held-back row that would
  // not have won anyway is outranked by a trusted assignment and changes
  // nothing.
  //
  // `peripheral_control` is protective, but a row from a group the device is a
  // stored member of and does not execute in applies only per device class
  // where it is at least as strict (#13824 A3d, peripheralStrictness.ts). It is
  // set aside the same way (#14069), so the winner shown is the link the device
  // has without the group, and the group's row is the restriction beside it.
  // It is not a refusal of the group, so it is not written to the audit below.
  const restrictOnlyFeatures: Partial<Record<ConfigFeatureType, RestrictOnlyFeature>> = {};
  const heldBackByGroup = new Map<string, Array<{
    policyId: string;
    policyName: string;
    featureType: ConfigFeatureType;
    outcome: 'applied_as_restriction' | 'not_applied';
  }>>();
  const seenFeatureTypes = new Set<string>();
  // A protective row matches the device's stored groups only (restrictive);
  // one from a group the device is not a stored member of never matched.
  const matched = rows.filter((row) => row.assignmentLevel !== 'device_group'
    || isExecutionGatedFeatureType(row.featureType as ConfigFeatureType)
    || storedGroups.has(groupKey(row.assignmentTargetId)));
  const sorted = executionGroups.size === assignmentGroupIds.length
    ? matched
    : matched.filter((row) => {
        const ft = row.featureType as ConfigFeatureType;
        const wouldWin = !seenFeatureTypes.has(ft);
        seenFeatureTypes.add(ft);
        if (row.assignmentLevel !== 'device_group') return true;
        // An execution-gated row applies only from an execution group (capability).
        const group = groupKey(row.assignmentTargetId);
        if (executionGroups.has(group)) return true;
        const restrictOnly = (feature: ResolvedFeature): RestrictOnlyFeature => ({
          ...feature,
          featureLinkId: row.featureLinkId,
          deviceOrgId: device.orgId,
          ...(notAdmittedGroups.has(group) ? { appliesAfterAdmission: true as const } : {}),
        });
        if (isRestrictOnlyFromNonExecutionGroup(ft)) {
          if (wouldWin) restrictOnlyFeatures[ft] = restrictOnly(toResolvedFeature(row));
          return false;
        }
        if (!isExecutionGatedFeatureType(ft)) return true;
        const restricts = wouldWin && isRestrictOnlyFromSelfReportedGroup(ft);
        if (restricts) {
          restrictOnlyFeatures[ft] = restrictOnly(toResolvedFeature(row));
        }
        const held = heldBackByGroup.get(row.assignmentTargetId) ?? [];
        held.push({
          policyId: row.policyId,
          policyName: row.policyName,
          featureType: ft,
          outcome: restricts ? 'applied_as_restriction' : 'not_applied',
        });
        heldBackByGroup.set(row.assignmentTargetId, held);
        return false;
      });
  if (refusedGroups.length > 0) {
    auditRefusedExecutionGroups(
      device.orgId,
      'config_policy.execution_target_refused_agent_reported_fields',
      refusedGroups,
      (group) => ({ features: heldBackByGroup.get(group.id) ?? [] }),
    );
  }

  // 7. First match per feature type wins
  const features: Record<string, ResolvedFeature> = {};
  const chainMap = new Map<string, {
    level: ConfigAssignmentLevel;
    targetId: string;
    policyId: string;
    policyName: string;
    priority: number;
    featureTypes: Set<ConfigFeatureType>;
  }>();

  for (const row of sorted) {
    const ft = row.featureType as ConfigFeatureType;
    if (!features[ft]) {
      features[ft] = toResolvedFeature(row);
    }

    const chainKey = `${row.assignmentLevel}:${row.assignmentTargetId}:${row.policyId}`;
    const existing = chainMap.get(chainKey);
    if (existing) {
      existing.featureTypes.add(ft);
    } else {
      chainMap.set(chainKey, {
        level: row.assignmentLevel as ConfigAssignmentLevel,
        targetId: row.assignmentTargetId,
        policyId: row.policyId,
        policyName: row.policyName,
        priority: row.assignmentPriority,
        featureTypes: new Set([ft]),
      });
    }
  }

  // #6960: name the software policy generated from the winning security_agents
  // link. Same partner-wide visibility as the link query above: the generated
  // policy is owned on the config policy's axis, which may be the partner.
  const securityAgents = features.security_agents;
  if (securityAgents?.featureLinkId) {
    const linkId = securityAgents.featureLinkId;
    const [managed] = await withDevicePartnerPolicyVisibility(executor, org?.partnerId ?? null, (ex) =>
      ex
        .select({ id: softwarePolicies.id })
        .from(softwarePolicies)
        .where(eq(softwarePolicies.managedByLinkId, linkId))
        .limit(1),
    );
    securityAgents.managedSoftwarePolicyId = managed?.id ?? null;
  }

  const inheritanceChain: EffectiveConfiguration['inheritanceChain'] = Array.from(chainMap.values()).map((entry) => ({
    ...entry,
    featureTypes: Array.from(entry.featureTypes),
  }));

  // Synthesizes the virtual bottom-of-hierarchy "Breeze Defaults" layer for every
  // feature type with no real winner. The BREEZE_DEFAULTS_SENTINEL ids, priority 0,
  // and sourceLevel:'default' are sentinels the UI keys off to exclude this node from
  // assigned-policy counts. Opt-in so existing callers are unaffected.
  if (opts?.includeBaseline) {
    const synthesized: ConfigFeatureType[] = [];
    for (const entry of getPolicyBaselineDefaults()) {
      if (features[entry.featureType]) continue;
      features[entry.featureType] = {
        featureType: entry.featureType,
        featurePolicyId: null,
        inlineSettings: entry.inlineSettings,
        sourceLevel: 'default',
        sourceTargetId: BREEZE_DEFAULTS_SENTINEL,
        sourcePolicyId: BREEZE_DEFAULTS_SENTINEL,
        sourcePolicyName: 'Breeze Defaults',
        sourcePriority: 0,
        inheritedFromPolicyId: null,
        inheritedFromPolicyName: null,
      };
      synthesized.push(entry.featureType);
    }
    if (synthesized.length > 0) {
      inheritanceChain.push({
        level: 'default',
        targetId: BREEZE_DEFAULTS_SENTINEL,
        policyId: BREEZE_DEFAULTS_SENTINEL,
        policyName: 'Breeze Defaults',
        priority: 0,
        featureTypes: synthesized,
      });
    }
  }

  return {
    deviceId,
    features,
    inheritanceChain,
    ...(Object.keys(restrictOnlyFeatures).length > 0 ? { restrictOnlyFeatures } : {}),
  };
}

export async function resolveEffectiveConfig(
  deviceId: string,
  auth: AuthContext,
  opts?: { includeBaseline?: boolean }
): Promise<EffectiveConfiguration | null> {
  return resolveEffectiveConfigWithExecutor(db, deviceId, auth, opts);
}

// ============================================
// Preview — diff current vs proposed
// ============================================

/** A preview named a policy the caller may not read. Routes answer 404. */
export class PolicyNotReadableError extends Error {
  readonly code = 'CONFIG_POLICY_NOT_FOUND';
  constructor() {
    super('Configuration policy not found');
    this.name = 'PolicyNotReadableError';
  }
}

export async function previewEffectiveConfig(
  deviceId: string,
  changes: { add?: Array<{ configPolicyId: string; level: ConfigAssignmentLevel; targetId: string; priority?: number }>; remove?: string[] },
  auth: AuthContext
): Promise<{ current: EffectiveConfiguration | null; proposed: EffectiveConfiguration | null } | null> {
  // An added policy is named in the proposed result. Refuse one the caller may
  // not read (W03a) before anything else runs, so the preview is never a way
  // to learn a hidden policy's name or settings from its id.
  const addedIds = [...new Set((changes.add ?? []).map((a) => a.configPolicyId))];
  if (addedIds.length > 0) {
    const readable = new Set(await readablePolicyIds(auth, addedIds));
    if (addedIds.some((id) => !readable.has(id))) throw new PolicyNotReadableError();
  }

  // Resolve current config outside the transaction (read-only)
  const current = await resolveEffectiveConfig(deviceId, auth);
  if (!current) return null;

  // Use a transaction with forced rollback so changes are never committed.
  // This is safe for both adds and removes — the DB state is always restored.
  class PreviewRollback extends Error {}

  let proposed: EffectiveConfiguration | null = null;
  try {
    await db.transaction(async (tx) => {
      // Apply proposed additions
      if (changes.add?.length) {
        for (const assignment of changes.add) {
          await tx.insert(configPolicyAssignments).values({
            configPolicyId: assignment.configPolicyId,
            level: assignment.level,
            targetId: assignment.targetId,
            priority: assignment.priority ?? 0,
            assignedBy: auth.user.id,
          }).onConflictDoNothing();
        }
      }

      // Apply proposed removals
      if (changes.remove?.length) {
        await tx.delete(configPolicyAssignments).where(
          inArray(configPolicyAssignments.id, changes.remove)
        );
      }

      // Resolve the proposed config within the transaction's view
      proposed = await resolveEffectiveConfigWithExecutor(tx, deviceId, auth);

      // Force rollback — no changes are persisted
      throw new PreviewRollback();
    });
  } catch (err) {
    if (!(err instanceof PreviewRollback)) throw err;
  }

  return { current, proposed };
}

// ============================================
// Validation helpers
// ============================================

const FEATURE_TABLE_MAP: Partial<Record<ConfigFeatureType, { table: any; orgIdCol: any }>> = {
  // Every linked feature type is handled separately in
  // validateFeaturePolicyExists: rings are pure partner-axis; software /
  // security / alert-rule / compliance / sensitive-data / peripheral /
  // maintenance are dual-ownership (org XOR partner,
  // #2126/#2127/#2128/#2129/#2131); backup links a dual-ownership
  // backup_profiles selection profile (spec 2026-07-13), with a legacy
  // fallback accepting an org-owned backup_configs id from pre-profile links.
};

/**
 * Feature types whose LINKED standalone table supports partner ownership, and
 * may therefore carry a featurePolicyId on a PARTNER-WIDE config policy:
 * update rings are pure partner-axis; software policies are dual-ownership
 * (#2126). Grows as more template tables migrate to dual-axis (epic #2135).
 * The featureLinks routes consult this set instead of hardcoding 'patch'.
 */
export const PARTNER_LINKABLE_FEATURE_TYPES: ReadonlySet<ConfigFeatureType> = new Set([
  'patch',
  'software_policy',
  'security',
  'compliance',
  'sensitive_data',
  'peripheral_control',
  'maintenance',
  // backup (spec 2026-07-13): links a dual-ownership backup_profiles
  // selection profile; partner-wide links resolve each device org's DEFAULT
  // destination at job time (backup_configs stays org-owned — credentials).
  'backup',
  // security_agents (#6960): inline-only and always partner-wide capable. Its
  // featurePolicyId must stay NULL (validateFeaturePolicyExists refuses one);
  // the generated software policy is owned on the config policy's own axis and
  // found via software_policies.managed_by_link_id.
  'security_agents',
  // #10100: partner-wide inline settings; featurePolicyId is always refused below.
  'containment',
  // #11065: partner-wide inline settings; featurePolicyId is always refused below.
  'oem_updates',
  // #10838: partner-wide inline settings; featurePolicyId is always refused.
  'wake_on_lan',
]);

/**
 * True when featurePolicyId references a backup_profiles row (vs a legacy
 * backup_configs destination id). Routes use this to pick the right inline
 * settings schema for backup links.
 *
 * Existence probe, run in the CALLER'S OWN context (#4673 W03). It used to
 * escape to a system context because a PARTNER-WIDE profile (org_id NULL) was
 * RLS-invisible to an org-scoped token, so an org admin linking one would have
 * it misclassified as a legacy destination id and rejected with a nonsense
 * error. `backup_profiles_partner_wide_select` (W01) now grants that read to the
 * profile's own partner, and `breeze.current_partner_id` is set on every user,
 * bearer and partner-API context — so the escape is no longer needed.
 *
 * Deliberate TIGHTENING: escaped, this probe saw EVERY tenant's profiles and
 * relied on validateFeaturePolicyExists to re-tenant the link. Under the
 * caller's own context a FOREIGN partner's profile now reads as absent, so the
 * id falls through to the legacy-destination branch and
 * validateFeaturePolicyExists rejects it — the same outcome, reached one step
 * earlier and without an RLS bypass. Tenancy of the link is still enforced
 * there, on the owner axis; this probe only picks the inline settings schema.
 */
export async function isBackupProfileReference(
  featurePolicyId: string | null | undefined
): Promise<boolean> {
  if (!featurePolicyId) return false;
  const [row] = await db
    .select({ id: backupProfiles.id })
    .from(backupProfiles)
    .where(eq(backupProfiles.id, featurePolicyId))
    .limit(1);
  return !!row;
}

export async function validateFeaturePolicyExists(
  featureType: ConfigFeatureType,
  featurePolicyId: string | undefined | null,
  owner: { orgId: string | null; partnerId: string | null }
): Promise<{ valid: boolean; error?: string }> {
  // #6960: inline-only. No linked table, so any featurePolicyId is refused.
  if (featureType === 'security_agents') {
    return featurePolicyId
      ? { valid: false, error: 'A security_agents feature link carries its settings inline; featurePolicyId must not be set.' }
      : { valid: true };
  }

  if (featureType === 'patch') {
    if (!featurePolicyId) {
      return { valid: true };
    }

    // Rings are partner-axis. A partner-wide policy (#1724) carries partnerId
    // directly (orgId null); an org-scoped policy derives it from its org.
    const partnerId =
      owner.partnerId ?? (owner.orgId ? await resolvePartnerIdForOrg(owner.orgId) : null);
    if (!partnerId) {
      return { valid: false, error: `Update ring "${featurePolicyId}" not found — organization has no partner` };
    }

    // System context, for the same reason the `backup` branch below already
    // does it (#2822): `patch_policies` is partner-axis, so an org-scoped
    // caller (accessiblePartnerIds = []) sees zero rows and a perfectly valid
    // ring link is rejected as `not found for this partner`. The lookup is
    // self-tenanted by the `partnerId` derived from the config policy's own
    // owner above, so escaping RLS here cannot reach another partner's rings.
    const [ring] = await readWithPartnerAxisVisibility(() =>
      db
        .select({ id: patchPolicies.id, enabled: patchPolicies.enabled })
        .from(patchPolicies)
        .where(
          and(
            eq(patchPolicies.id, featurePolicyId),
            eq(patchPolicies.partnerId, partnerId),
            eq(patchPolicies.kind, 'ring')
          )
        )
        .limit(1)
    );

    if (!ring) {
      return { valid: false, error: `Update ring "${featurePolicyId}" not found for this partner` };
    }
    // #8678: DELETE /update-rings/:id is a soft delete. The resolver treats a
    // disabled ring as an invalid reference (patching held), so linking one
    // would create a policy that is broken on arrival.
    if (ring.enabled !== true) {
      return { valid: false, error: `Update ring "${featurePolicyId}" has been deleted or disabled` };
    }

    return { valid: true };
  }

  if (featureType === 'backup') {
    if (!featurePolicyId) {
      return { valid: true };
    }
    // Preferred reference: a dual-ownership backup_profiles selection profile
    // (org-owned in the config policy's own org, or partner-wide under its
    // partner). Legacy fallback: pre-profile links stored the org's
    // backup_configs (storage destination) id in featurePolicyId — still
    // accepted for org-owned config policies so existing links keep saving.
    const partnerId =
      owner.partnerId ?? (owner.orgId ? await resolvePartnerIdForOrg(owner.orgId) : null);
    const profileConditions: SQL[] = [];
    if (owner.orgId) {
      profileConditions.push(eq(backupProfiles.orgId, owner.orgId));
    }
    if (partnerId) {
      profileConditions.push(
        sql`(${backupProfiles.orgId} IS NULL AND ${backupProfiles.partnerId} = ${partnerId})`
      );
    }
    // Both lookups run in the CALLER'S OWN context (#4673 W03) and are
    // self-tenanted by the owner axis above. They used to escape to a system
    // context because a partner-wide profile (org_id NULL) was RLS-invisible to
    // an org-scoped token, so validating in the caller's context rejected a
    // legitimate org-policy → partner-wide-profile link as "not found".
    // `backup_profiles_partner_wide_select` (W01) grants exactly that read to
    // the profile's own partner, which is the only partner these conditions can
    // name: `owner.partnerId` comes from the config policy the caller already
    // loaded under RLS, or from that policy's org via resolvePartnerIdForOrg.
    // `backup_configs` is org-only and needs no branch — the org-equality
    // condition already matches what breeze_has_org_access admits.
    if (profileConditions.length > 0) {
      const [profile] = await db
        .select({ id: backupProfiles.id })
        .from(backupProfiles)
        .where(and(eq(backupProfiles.id, featurePolicyId), or(...profileConditions)))
        .limit(1);
      if (profile) {
        return { valid: true };
      }
    }
    const ownerOrgId = owner.orgId;
    if (ownerOrgId) {
      const [config] = await db
        .select({ id: backupConfigs.id })
        .from(backupConfigs)
        .where(and(eq(backupConfigs.id, featurePolicyId), eq(backupConfigs.orgId, ownerOrgId)))
        .limit(1);
      if (config) {
        return { valid: true };
      }
    }
    return {
      valid: false,
      error: `Backup profile "${featurePolicyId}" not found for this organization or partner`,
    };
  }

  if (
    featureType === 'software_policy' ||
    featureType === 'security' ||
    featureType === 'compliance' ||
    featureType === 'sensitive_data' ||
    featureType === 'peripheral_control' ||
    featureType === 'maintenance'
  ) {
    if (!featurePolicyId) {
      return { valid: true };
    }

    // Software (#2126), security (#2127), compliance
    // (#2129, automation_policies), sensitive-data, and peripheral-control
    // (#2131) policies are dual-ownership. A config policy may link:
    //  - an org-owned policy belonging to the config policy's own org
    //  - a partner-owned ("all orgs") template belonging to the config
    //    policy's partner (derived from its org for org-owned config policies)
    // A partner-wide config policy (orgId null) can only link partner-owned
    // templates — there is no owning org to anchor an org-owned one.
    const dualAxis = featureType === 'software_policy'
      ? { table: softwarePolicies, label: 'Software policy' }
      : featureType === 'security'
        ? { table: securityPolicies, label: 'Security policy' }
        : featureType === 'compliance'
          ? { table: automationPolicies, label: 'Compliance policy' }
          : featureType === 'sensitive_data'
            ? { table: sensitiveDataPolicies, label: 'Sensitive data policy' }
            : featureType === 'peripheral_control'
              ? { table: peripheralPolicies, label: 'Peripheral policy' }
              : { table: maintenanceWindows, label: 'Maintenance window' };
    const partnerId =
      owner.partnerId ?? (owner.orgId ? await resolvePartnerIdForOrg(owner.orgId) : null);

    const ownershipConditions: SQL[] = [];
    if (owner.orgId) {
      ownershipConditions.push(eq(dualAxis.table.orgId, owner.orgId));
    }
    if (partnerId) {
      ownershipConditions.push(
        sql`(${dualAxis.table.orgId} IS NULL AND ${dualAxis.table.partnerId} = ${partnerId})`
      );
    }
    if (ownershipConditions.length === 0) {
      return { valid: false, error: `${dualAxis.label} "${featurePolicyId}" not found — no owning organization or partner` };
    }

    // #6960: a software policy GENERATED from a security_agents link belongs to
    // that link and resolves through its own dimension; linking it as an
    // ordinary software_policy would let a customer link arm or shadow it.
    const managedExclusion = featureType === 'software_policy' ? [isNull(softwarePolicies.managedByLinkId)] : [];
    const [row] = await db
      .select({ id: dualAxis.table.id })
      .from(dualAxis.table)
      .where(and(eq(dualAxis.table.id, featurePolicyId), or(...ownershipConditions), ...managedExclusion))
      .limit(1);

    if (!row) {
      // sensitive_data historically also accepts a featurePolicyId that
      // references another Configuration Policy (whole-policy linking) — the
      // generic fallback below used to allow it. Preserve that with the same
      // dual-axis ownership conditions (config policies are dual-owned).
      if (featureType === 'sensitive_data') {
        const cpConditions: SQL[] = [];
        if (owner.orgId) {
          cpConditions.push(eq(configurationPolicies.orgId, owner.orgId));
        }
        if (partnerId) {
          cpConditions.push(
            sql`(${configurationPolicies.orgId} IS NULL AND ${configurationPolicies.partnerId} = ${partnerId})`
          );
        }
        if (cpConditions.length > 0) {
          const [configPolicy] = await db
            .select({ id: configurationPolicies.id })
            .from(configurationPolicies)
            .where(and(eq(configurationPolicies.id, featurePolicyId), or(...cpConditions)))
            .limit(1);
          if (configPolicy) {
            return { valid: true };
          }
        }
      }
      return { valid: false, error: `${dualAxis.label} "${featurePolicyId}" not found for this organization or partner` };
    }

    return { valid: true };
  }

  if (
    featureType === 'event_log' ||
    featureType === 'hardware_monitoring' ||
    featureType === 'time_sync' ||
    featureType === 'workload_inventory' ||
    featureType === 'onedrive_helper' ||
    featureType === 'vulnerability' ||
    featureType === 'device_lifecycle' ||
    featureType === 'monitors' ||
    featureType === 'warranty' ||
    featureType === 'system_protection' ||
    featureType === 'containment' ||
    featureType === 'oem_updates'
  ) {
    // These have no policy table — they require inlineSettings.
    //
    // Being absent from this list is NOT a harmless omission: the fall-through
    // below accepts any id that happens to name a configuration policy in the
    // same org (whole-policy linking), so the write proceeds and the
    // `config_policy_feature_links_reference_integrity` trigger rejects it —
    // a 500 where the caller should have got a 400 naming the mistake.
    if (featurePolicyId) {
      return { valid: false, error: `${featureType} feature type does not support featurePolicyId; use inlineSettings instead` };
    }
    return { valid: true };
  }

  // (sensitive_data is handled in the dual-axis branch above, including its
  // legacy config-policy-reference fallback.)

  if (!featurePolicyId) {
    return { valid: true }; // inline-only is allowed; schema ensures inlineSettings is present
  }

  // Every remaining feature type references an org-scoped policy table. A
  // partner-wide policy (orgId null, #1724) cannot link one — patch (rings,
  // partner-axis) is the only linked feature valid partner-wide and returned
  // above. The route blocks this upstream; guard here as defense-in-depth.
  const orgId = owner.orgId;
  if (!orgId) {
    return {
      valid: false,
      error: `The "${featureType}" feature policy is organization-scoped and cannot be linked to a partner-wide configuration policy`,
    };
  }

  // Check if it's a reference to another Configuration Policy (whole-policy linking)
  const [configPolicy] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(and(eq(configurationPolicies.id, featurePolicyId), eq(configurationPolicies.orgId, orgId)))
    .limit(1);

  if (configPolicy) {
    return { valid: true };
  }

  // Fall through to per-feature-type policy validation
  const mapping = FEATURE_TABLE_MAP[featureType];
  if (!mapping) {
    return { valid: false, error: `Unknown feature type: ${featureType}` };
  }

  const [row] = await db
    .select({ id: mapping.table.id })
    .from(mapping.table)
    .where(and(eq(mapping.table.id, featurePolicyId), eq(mapping.orgIdCol, orgId)))
    .limit(1);

  if (!row) {
    return { valid: false, error: `Policy "${featurePolicyId}" not found in this organization` };
  }

  return { valid: true };
}
