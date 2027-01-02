import { brandingWriteError } from '../../services/helperBranding';
import { listAssignments } from '../../services/configurationPolicy';
import { Hono, type Context, type Next } from 'hono';
import { zValidator } from '../../lib/validation';
import { zodValidationErrorBody } from '../../lib/zodIssues';
import type { AuthContext } from '../../middleware/auth';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import {
  backupInlineSettingsSchema,
  backupProfileLinkedInlineSettingsSchema,
  clientSuppliedWarrantyHpCmslConsent,
  duplicateComplianceItemNameMessage,
  duplicateComplianceItemNames,
  overlongComplianceItemNameMessage,
  overlongComplianceItemNames,
  hardwareMonitoringInlineSettingsSchema,
  helperInlineSettingsSchema,
  maintenanceInlineSettingsSchema,
  monitorsInlineSettingsSchema,
  onedriveHelperInlineSettingsSchema,
  patchInlineSettingsSchema,
  timeSyncInlineSettingsSchema,
  workloadInventoryInlineSettingsSchema,
  systemProtectionInlineSettingsSchema,
  containmentInlineSettingsSchema,
  wakeOnLanInlineSettingsSchema,
  warrantyHpCmslRequested,
  warrantyInlineSettingsSchema,
} from '@breeze/shared/validators';
import { ORG_SCOPED_ONLY_FEATURE_TYPES, isRetiredConfigFeatureType } from '@breeze/shared/constants';
import { writeRouteAudit } from '../../services/auditEvents';
import { projectFeatureLinksForReader } from '../../services/configPolicyLinkProjection';
import { featureLinkUpdateAuditDetails } from '../../services/configPolicyLinkAudit';
import { invalidateRemoteAccessCache } from '../../services/remoteAccessPolicy';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { codeAuthorityFor, ConfigPolicyCodeAuthoringError } from '../../services/configPolicyCodeAuthoring';
import {
  checkSecurityAgentsLinkWrite,
  SecurityAgentsLinkWriteError,
} from '../../services/securityAgents/securityAgentsLinkWrite';
import {
  checkOemUpdatesLinkWrite,
  OemUpdatesLinkWriteError,
} from '../../services/oemUpdates/oemUpdatesLinkWrite';
import { isCategoryOpen, SHIPPED_OEM_LANES } from '../../services/oemUpdates/toolManifest';
import { OEM_CATEGORIES, OEM_LANES, type OemCategory, type OemUpdatesGateSnapshot } from '@breeze/shared';
import {
  checkOemUpdatesArmAllowed,
  mayArmOemUpdates,
  oemUpdatesPreviousForWrite,
  overrideDeleteArmsOemUpdates,
} from './oemUpdatesGate';
import {
  checkPatchBitLockerArmAllowed,
  overrideDeleteArmsPatchBitLocker,
  patchBitLockerPreviousForWrite,
} from './patchBitLockerGate';
import { patchBitLockerTurnsOn, PatchBitLockerLinkWriteError } from '../../services/patchBitLockerLinkWrite';
import {
  getConfigPolicy,
  getRetiredFeatureLink,
  addFeatureLink,
  updateFeatureLink,
  removeFeatureLink,
  listFeatureLinks,
  validateFeaturePolicyExists,
  deviceLifecycleInlineSettingsSchema,
  pamInlineSettingsSchema,
  remoteAccessInlineSettingsSchema,
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PARTNER_LINKABLE_FEATURE_TYPES,
  isBackupProfileReference,
  WarrantyConsentError,
  BackupDestinationNotInOrgError,
  PamLinkWriteError,
} from '../../services/configurationPolicy';
import { isMonitorAttachableToPolicy } from '../../services/monitors/monitorAttachability';
import { getMonitorDefinition } from '../../services/monitors/monitorService';
import { pgErrorCode, pgErrorConstraint } from '../../utils/pgErrors';
import {
  MAX_MAX_SESSION_DURATION_HOURS,
  MIN_MAX_SESSION_DURATION_HOURS,
} from '../../services/remoteAccessPolicy';
import {
  addFeatureLinkSchema,
  updateFeatureLinkSchema,
  idParamSchema,
  linkIdParamSchema,
} from './schemas';
import { AutomationReferenceAuthorizationError } from '../../services/automationReferenceAuthorization';
import { AutomationValidationError, normalizeAutomationActions } from '../../services/automationRuntime';
import { AutomationTriggerError, automationSettingsTriggerError } from '../../services/configPolicyAutomationTriggers';
import { ScheduleTimeZoneError, scheduleTimeZoneErrorBody } from '../../services/scheduleTimeZone';
import { checkHpCmslWriteAllowed, overrideDeleteStartsHpCmslCollection, warrantyCollectionInForce, warrantyLinkEnablesCollection } from './hpCmslGate';
import {
  checkExecutableRulesArmAllowed, inheritedSoftwarePolicyLink, linkBringsExecutableRules, linkChangeBringsExecutableRules,
  softwarePolicyLinkInEffect,
} from './executableRulesGate';
import {
  checkAutomaticSoftwareChangeAllowed, linkSoftwareChange, newLinkSoftwareChange,
} from './automaticSoftwareChangeGate';
import { LockedLinkWriteRefusal } from '../../services/configPolicySoftwarePolicyLink';
import { checkSecurityQuarantineWrite } from './securityQuarantineGate';
import { checkSecurityRuleSetsWrite } from './securityRuleSetGate';
import { checkSecurityAgentsArmAllowed, mayArmSecurityAgents, overrideDeleteArmsSecurityAgents } from './securityAgentsGate';
import { checkPamLinkWriteAllowed } from './pamLinkGate';
import { automationOverrideDeleteActsBeyond, checkAutomationLinkWrite, checkAutomationReachAllowed } from './automationExecuteGate';
import {
  uncollectableComplianceRegistryPathMessage,
  uncollectableComplianceRegistryPaths,
} from '../agents/policyProbeSafety';
import { withoutFeatureLinkAuthority } from '../../services/securityScanQuarantineAuthority';
import type { SensitiveDataAuthorityValues } from '../../services/sensitiveDataPolicyAuthority';
import { vendorStage } from '../../services/vendorCanary';

/**
 * 400 body when two compliance rule sets in the link share a name, a name
 * is longer than 200 characters, or a registry_check names a path the agent
 * never collects (#11976), else null.
 * A rule set is identified by (feature link, name) across saves: the
 * evaluator's persisted state, the due check and the compliance alert all key
 * on it, so two with one name would share a state row and an alert. The rest
 * of the compliance shape is not validated here (the web tab's saved shape
 * predates complianceInlineSettingsSchema); the service refuses duplicates
 * again for callers that bypass this route.
 */
function complianceNamesRefusal(settings: unknown) {
  const items = settings && typeof settings === 'object' ? (settings as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return null;
  const objects = items.filter((item): item is { name?: unknown } => !!item && typeof item === 'object');
  const names = duplicateComplianceItemNames(objects);
  if (names.length > 0) {
    return {
      error: duplicateComplianceItemNameMessage(names[0]!),
      code: 'DUPLICATE_COMPLIANCE_RULE_SET_NAME' as const,
      names,
    };
  }
  // The name is copied into 200-character state, alert and automation-run
  // columns; rows saved before this cap keep loading.
  const overlong = overlongComplianceItemNames(objects);
  if (overlong.length > 0) {
    return {
      error: overlongComplianceItemNameMessage(overlong[0]!),
      code: 'COMPLIANCE_RULE_SET_NAME_TOO_LONG' as const,
      names: overlong,
    };
  }
  // The probe builder drops these paths, so the rule would report "Registry
  // value not found" on every evaluation.
  const uncollectable = uncollectableComplianceRegistryPaths(settings);
  if (uncollectable.length > 0) {
    return {
      error: uncollectableComplianceRegistryPathMessage(uncollectable[0]!),
      code: 'COMPLIANCE_REGISTRY_PATH_NOT_COLLECTED' as const,
      paths: uncollectable,
    };
  }
  return null;
}

// The `config_policy_monitors_compat` deferred constraint trigger
// (2026-10-16-160300-monitor-definitions.sql) is the owner-compatibility
// authority for monitor attachments — it fires at COMMIT, after the insert
// this route issues has already returned, so the 23514 surfaces from the
// `await addFeatureLink(...)` / `await updateFeatureLink(...)` call itself.
// Mapped to a 400 here rather than left to bubble as a raw 500.
const MONITOR_NOT_ATTACHABLE_CONSTRAINT = 'config_policy_monitors_compat';

function isMonitorNotAttachableDbError(err: unknown): boolean {
  return pgErrorCode(err) === '23514' && pgErrorConstraint(err) === MONITOR_NOT_ATTACHABLE_CONSTRAINT;
}

/**
 * An automation or compliance link can make devices run a script or a command,
 * so its write carries the writer's script authority for the shared write path
 * to judge (services/configPolicyCodeAuthoring.ts).
 */
function isCodeRunningFeatureType(featureType: string): boolean {
  return featureType === 'automation' || featureType === 'compliance';
}

/**
 * #13623: validate each automation item's actions with the same normaliser the
 * write path uses, BEFORE any write, so an incomplete action (e.g. run_script
 * without a script) answers 400 with its message instead of a 500. Then the
 * trigger list's checks that need no stored state (#13837): the cap, the
 * shared schema, the quiet period, answered with their code. Pure function:
 * no query, so no transaction/rollback interplay with the caller.
 */
function automationSettingsError(settings: unknown): { error: string; code?: string } | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const items = (settings as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const actions = item && typeof item === 'object' && !Array.isArray(item)
      ? (item as { actions?: unknown }).actions ?? []
      : [];
    try {
      normalizeAutomationActions(actions);
    } catch (error) {
      if (error instanceof AutomationValidationError) return { error: error.message };
      throw error;
    }
  }
  const triggerError = automationSettingsTriggerError(settings);
  return triggerError ? { error: triggerError.message, code: triggerError.code } : null;
}

export const featureLinkRoutes = new Hono();
const requireConfigPolicyRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireConfigPolicyWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);

// Feature types whose per-feature config is fundamentally org-scoped and cannot
// be authored on a partner-wide policy (#1724). Sourced from
// `@breeze/shared/constants` (ORG_SCOPED_ONLY_FEATURE_TYPES) so the web-side
// tab gating (ConfigPolicyDetailPage.tsx, #2101) can't drift from this rule.
// Rejecting these at the feature-link write layer keeps the read side
// (effective-config resolution) and the write side consistent — a
// partner-wide policy never advertises coverage that can't be delivered.
//
// patch is deliberately NOT here: update rings are partner-axis (partner_id, no
// org_id) and the patch scheduler groups by each device's own org, so a
// partner-wide patch policy resolves and schedules end-to-end across every org
// under the partner. See configPolicyPatching.ts.
const ORG_SCOPED_ONLY_FEATURES: ReadonlySet<string> = ORG_SCOPED_ONLY_FEATURE_TYPES;

// GET /:id/features — list feature links for a policy
// GET /oem-updates/gates — which vendor update categories the Vendor updates
// tab may offer (#11070). Code-manifest state only, no tenant data; a category
// closed here cannot be stored true (oem_updates_category_gate_closed).
// Registered before the /:id routes so the literal path is never read as an id.
featureLinkRoutes.get(
  '/oem-updates/gates',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  (c) => {
    const auth = c.get('auth') as AuthContext;
    const data: OemUpdatesGateSnapshot = {
      lanes: OEM_LANES.map((lane) => ({
        lane,
        shipped: SHIPPED_OEM_LANES.includes(lane),
        // A vendor canary partner (#11065 observe-first) may switch on a lane
        // that has not shipped, for its read-only observation. Its categories
        // stay closed. Only a partner-scoped caller carries a partner here.
        observable: vendorStage('oem_updates', lane, auth?.partnerId ?? null) !== 'off',
        categories: Object.fromEntries(
          OEM_CATEGORIES.map((category) => [category, isCategoryOpen(lane, category)]),
        ) as Record<OemCategory, boolean>,
      })),
    };
    return c.json({ data });
  }
);

featureLinkRoutes.get(
  '/:id/features',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id } = c.req.valid('param');

    // A read (W03a): the read predicate, so an org admin sees the features of
    // an MSP-managed policy that applies to its organization.
    const policy = await getConfigPolicy(id, auth, { access: 'read' });
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    const links = projectFeatureLinksForReader(await listFeatureLinks(id), policy.orgId, auth);
    return c.json({ data: links });
  }
);

// POST /:id/features — add a feature link
// #5511 W02 (contract D3): HP CMSL consent is stamped by the server from the
// authenticated session, never accepted from a client. One literal, shared by
// the POST/PATCH pre-checks and the service-error mapping, so the code a UI
// branches on cannot drift between them.
const WARRANTY_CONSENT_REFUSAL = {
  error: 'HP CMSL consent is recorded by the server from your authenticated session. Remove hpCmsl.consent from the request and send it again.',
  code: 'WARRANTY_CONSENT_NOT_CLIENT_SETTABLE',
} as const;

export const RETIRED_FEATURE_TYPE_GONE = (featureType: string) => ({
  error: `Feature type "${featureType}" was retired by the alerting consolidation.`,
  hint: 'Author the condition as a monitor (POST /monitor-definitions) and attach it to the policy through the "monitors" feature link.',
  retiredFeatureType: featureType,
});
const rejectRetiredFeatureType = async (c: Context, next: Next) => {
  const body = await c.req.raw.clone().json().catch(() => null);
  const ft = (body as { featureType?: unknown } | null)?.featureType;
  if (isRetiredConfigFeatureType(ft)) return c.json(RETIRED_FEATURE_TYPE_GONE(ft), 410);
  await next();
};


// A remote_access link write changes what resolveRemoteAccessForDevice returns;
// its cache (served to the heartbeat for up to HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS,
// #8053) must drop, as the policy CRUD and assignment routes already do.
function invalidateRemoteAccessCacheFor(featureType: string): void {
  if (featureType === 'remote_access') invalidateRemoteAccessCache();
}

featureLinkRoutes.post(
  '/:id/features',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  rejectRetiredFeatureType,
  zValidator('json', addFeatureLinkSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    const policy = await getConfigPolicy(id, auth);
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    // Feature links carry the policy's actual settings (patch schedules, PAM,
    // remote access...), so editing them on a partner-wide policy has the same
    // all-orgs blast radius as creating one — gate on the same capability.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    // Partner-wide policies (org_id NULL, #1724) can't carry org-scoped feature
    // settings. Reject at write time so the scheduler/read-side stay consistent.
    if (policy.orgId === null && ORG_SCOPED_ONLY_FEATURES.has(data.featureType)) {
      return c.json(
        { error: `The "${data.featureType}" feature is not supported on partner-wide policies; it must be configured on an organization-scoped policy.` },
        400
      );
    }

    // PAM: the link decides whether elevation requests are captured on every
    // device the policy reaches, so adding one (switched on or off) needs
    // pam.manage_policy + MFA, the same as the PAM policy routes.
    // The service judges the same authority again (configPolicyPamLink.ts).
    const writesPamLink = data.featureType === 'pam';
    if (writesPamLink) {
      const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    if (data.featureType === 'helper' && data.inlineSettings) {
      const parsed = helperInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) return c.json(zodValidationErrorBody('Invalid helper settings', parsed.error), 400);
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'helper' && data.inlineSettings && 'branding' in data.inlineSettings) {
      const brandingErr = brandingWriteError(data.inlineSettings, (await listAssignments(id)).map((a) => a.level));
      if (brandingErr) return c.json({ error: brandingErr.error, details: brandingErr.details }, brandingErr.status);
    }

    // #5511 W02 (contract D4): enabling device-side HP warranty collection
    // installs HP software on every HP endpoint this policy reaches, so it
    // carries the deployment gate — devices.execute (and MFA, already enforced
    // route-level) — rather than the plain devices.write every other
    // feature-link write needs. Keyed on the RESULT of the write, not the
    // feature type: an alert-threshold edit installs nothing and stays ungated.
    if (data.featureType === 'warranty' && warrantyHpCmslRequested(data.inlineSettings)) {
      const gate = checkHpCmslWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined, {
        // Hidden-feature rule: only a write that turns collection on where it is not in force today is refused.
        newlyEnables: !warrantyCollectionInForce(policy),
      });
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // IOC auto-quarantine is a device-execution grant: devices:execute + MFA,
    // and the write stamps the stored authority scheduled scans dispatch under.
    let securityAuthority: SensitiveDataAuthorityValues | null = null;
    if (data.featureType === 'security') {
      const gate = checkSecurityQuarantineWrite(
        auth,
        c.get('permissions') as UserPermissions | undefined,
        { orgId: policy.orgId, partnerId: policy.partnerId },
        data.inlineSettings,
      );
      if (!gate.allowed) return c.json(gate.body, 403);
      securityAuthority = gate.executionAuthority;
      // #6263 W03: only rule sets every device the policy reaches can fetch.
      const ruleSets = await checkSecurityRuleSetsWrite(
        { orgId: policy.orgId, partnerId: policy.partnerId },
        data.inlineSettings,
      );
      if (!ruleSets.ok) return c.json(ruleSets.body, ruleSets.status);
    }

    // #6960: authorization (arming), NULL featurePolicyId, strict settings and
    // the enableable gate, in that order — see securityAgentsLinkWrite.ts.
    let securityAgentsArmAuthorized = false;
    if (data.featureType === 'security_agents') {
      securityAgentsArmAuthorized = mayArmSecurityAgents(auth, c.get('permissions') as UserPermissions | undefined);
      const check = checkSecurityAgentsLinkWrite({
        featurePolicyId: data.featurePolicyId ?? null,
        inlineSettings: data.inlineSettings ?? null,
        armAuthorized: securityAgentsArmAuthorized,
      });
      if (!check.ok) return c.json(check.refusal.body, check.refusal.status);
      data.inlineSettings = check.inlineSettings;
    }

    if (data.featureType === 'containment' && data.featurePolicyId) {
      return c.json({ error: 'containment is inline-only; featurePolicyId must not be set' }, 400);
    }

    if (data.featureType === 'wake_on_lan' && data.featurePolicyId) {
      return c.json({ error: 'wake_on_lan is inline-only; featurePolicyId must not be set' }, 400);
    }

    // #11070: arming (against the link in effect: the parent's, for a new
    // override), NULL featurePolicyId, strict settings and closed category
    // gates, in that order — see oemUpdatesLinkWrite.ts.
    let oemUpdatesArmAuthorized = false;
    if (data.featureType === 'oem_updates') {
      oemUpdatesArmAuthorized = mayArmOemUpdates(auth, c.get('permissions') as UserPermissions | undefined);
      const check = checkOemUpdatesLinkWrite({
        featurePolicyId: data.featurePolicyId ?? null,
        previous: oemUpdatesPreviousForWrite(policy),
        next: data.inlineSettings ?? null,
        armAuthorized: oemUpdatesArmAuthorized,
      });
      if (!check.ok) return c.json(check.refusal.body, check.refusal.status);
      data.inlineSettings = check.inlineSettings;
    }

    // #13202: turning on BitLocker suspension before restarts (against the patch
    // link in effect: the parent's, for a new override) needs devices.execute +
    // MFA, like arming vendor updates. Authorization before validation.
    let patchBitLockerArmAuthorized = false;
    if (data.featureType === 'patch') {
      const gate = checkPatchBitLockerArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      patchBitLockerArmAuthorized = gate.allowed;
      if (!gate.allowed && patchBitLockerTurnsOn(patchBitLockerPreviousForWrite(policy), data.inlineSettings ?? null)) {
        return c.json(gate.body, 403);
      }
    }

    // An automation that runs a script, runs a command or deploys software acts
    // on every device the policy reaches: devices:execute + MFA, like the
    // sibling device-acting links. Authorization before validation, so a caller
    // without the grant learns nothing from the validation messages.
    if (data.featureType === 'automation') {
      const gate = await checkAutomationLinkWrite(auth, c.get('permissions') as UserPermissions | undefined, null, data.inlineSettings);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Validate the referenced feature policy exists (only when a policy ID is provided)
    if (data.featurePolicyId) {
      // Most referenced feature policies are org-scoped and can't be linked to
      // a partner-owned policy (org_id NULL, #1724) — EXCEPT the feature types
      // whose standalone table supports partner ownership (update rings,
      // software policies, ... — see PARTNER_LINKABLE_FEATURE_TYPES).
      if (policy.orgId === null && !PARTNER_LINKABLE_FEATURE_TYPES.has(data.featureType)) {
        return c.json({ error: 'Cannot link an org-scoped feature policy to a partner-owned policy' }, 400);
      }
      const validation = await validateFeaturePolicyExists(
        data.featureType,
        data.featurePolicyId,
        { orgId: policy.orgId, partnerId: policy.partnerId }
      );
      if (!validation.valid) {
        return c.json({ error: validation.error }, 400);
      }
    }

    // A software_policy link names the software policy whose executable
    // allow/deny rules the PAM bridge evaluates. Linking one whose rules are in
    // force, where the link in effect named another, needs pam.manage_policy.
    if (
      data.featureType === 'software_policy'
      && await linkChangeBringsExecutableRules(data.featurePolicyId ?? null, softwarePolicyLinkInEffect(policy))
    ) {
      const gate = checkExecutableRulesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }
    // Linking one that uninstalls or installs software by itself needs devices.execute.
    const softwareChange = data.featureType === 'software_policy'
      && await newLinkSoftwareChange(data.featurePolicyId ?? null, softwarePolicyLinkInEffect(policy));
    if (softwareChange) {
      const gate = checkAutomaticSoftwareChangeAllowed(auth, c.get('permissions') as UserPermissions | undefined, softwareChange);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    if (data.featureType === 'patch') {
      const parsed = patchInlineSettingsSchema.safeParse(data.inlineSettings ?? {});
      if (!parsed.success) {
        // `issues` included so the web client (extractApiError) can render the messages.
        return c.json(
          zodValidationErrorBody('Invalid patch settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'backup' && data.inlineSettings) {
      const profileLinked = await isBackupProfileReference(data.featurePolicyId);
      const schema = profileLinked
        ? backupProfileLinkedInlineSettingsSchema
        : backupInlineSettingsSchema;
      const parsed = schema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid backup settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'pam' && data.inlineSettings) {
      const parsed = pamInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid pam settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'device_lifecycle' && data.inlineSettings) {
      const parsed = deviceLifecycleInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid device lifecycle settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    // #5511 W02 (contract D3): the consent refusal runs FIRST and on its own so
    // a client that supplied one gets a coded, actionable 400. Letting the
    // strict schema report it would produce a bare "Unrecognized key" with no
    // `code`, and silently stripping it would let a UI believe an acceptance
    // had been recorded when none was.
    if (data.featureType === 'warranty' && data.inlineSettings) {
      if (clientSuppliedWarrantyHpCmslConsent(data.inlineSettings)) {
        return c.json(WARRANTY_CONSENT_REFUSAL, 400);
      }
      const parsed = warrantyInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid warranty settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    // #6312: `maintenance` was the only inline shape with no write-time schema.
    // The evaluator degrades silently on every bad field (unknown recurrence ->
    // window never opens, bad timezone -> UTC, unparseable windowStart ->
    // midnight, non-positive duration -> never active), so a garbage payload
    // used to return 201 and leave a policy that suppresses nothing.
    if (data.featureType === 'maintenance' && data.inlineSettings) {
      const parsed = maintenanceInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid maintenance settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'remote_access' && data.inlineSettings) {
      const parsed = remoteAccessInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid remote access settings', parsed.error),
          400
        );
      }
      const rangeError = remoteAccessWriteRangeError(parsed.data);
      if (rangeError) return c.json({ error: rangeError }, 400);
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'onedrive_helper' && data.inlineSettings) {
      const parsed = onedriveHelperInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid onedrive_helper settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'monitors' && data.inlineSettings) {
      const parsed = monitorsInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid monitors settings', parsed.error),
          400
        );
      }
      // Two checks, both BEFORE the write. Visibility gets its own specific
      // 400; ownership compatibility is checked here rather than by catching
      // the database's guard, because that guard is a DEFERRABLE INITIALLY
      // DEFERRED constraint trigger and this route already runs inside the
      // middleware's ambient transaction — `addFeatureLink`'s own
      // db.transaction() is a SAVEPOINT whose release never forces the deferred
      // check, so the 23514 would land at the request's commit, after this
      // handler returned (same class as #5580).
      for (const item of parsed.data.items) {
        const monitor = await getMonitorDefinition(item.monitorId, auth);
        if (!monitor) {
          return c.json({ error: 'Unknown monitorId' }, 400);
        }
        if (!(await isMonitorAttachableToPolicy(item.monitorId, id))) {
          return c.json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
        }
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'automation') {
      const automationError = automationSettingsError(data.inlineSettings);
      if (automationError) return c.json(automationError, 400);
    }

    if (data.featureType === 'hardware_monitoring' && data.inlineSettings) {
      const parsed = hardwareMonitoringInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid hardware monitoring settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'time_sync' && data.inlineSettings) {
      const parsed = timeSyncInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid time sync settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'workload_inventory' && data.inlineSettings) {
      const parsed = workloadInventoryInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid workload inventory settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'containment') {
      const parsed = containmentInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(zodValidationErrorBody('Invalid containment settings', parsed.error), 400);
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'wake_on_lan') {
      const parsed = wakeOnLanInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(zodValidationErrorBody('Invalid wake on LAN settings', parsed.error), 400);
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'system_protection' && data.inlineSettings) {
      const parsed = systemProtectionInlineSettingsSchema.safeParse(data.inlineSettings);
      if (!parsed.success) {
        return c.json(
          zodValidationErrorBody('Invalid system protection settings', parsed.error),
          400
        );
      }
      data.inlineSettings = parsed.data;
    }

    if (data.featureType === 'compliance') {
      const refusal = complianceNamesRefusal(data.inlineSettings);
      if (refusal) return c.json(refusal, 400);
    }

    // addFeatureLink returns null (instead of throwing) on a duplicate — see the
    // comment on its onConflictDoNothing insert in configurationPolicy.ts for
    // why the raised-violation catch pattern doesn't work inside this route's
    // withDbAccessContext transaction.
    let link;
    try {
      link = data.featureType === 'security'
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { executionAuthority: securityAuthority },
          )
        : data.featureType === 'security_agents'
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { securityAgentsArmAuthorized },
          )
        : data.featureType === 'oem_updates'
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { oemUpdatesArmAuthorized },
          )
        : data.featureType === 'patch'
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { patchBitLockerArmAuthorized },
          )
        : isCodeRunningFeatureType(data.featureType)
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined) },
          )
        : writesPamLink
        ? await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id },
            undefined,
            { codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined) },
          )
        : await addFeatureLink(
            id,
            data.featureType,
            data.featurePolicyId,
            data.inlineSettings,
            { userId: auth.user.id }
          );
    } catch (error) {
      if (error instanceof AutomationTriggerError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      if (error instanceof AutomationValidationError) {
        return c.json({ error: error.message }, 400);
      }
      if (error instanceof ScheduleTimeZoneError) {
        return c.json(scheduleTimeZoneErrorBody('Invalid schedule', error.path), 400);
      }
      if (error instanceof AutomationReferenceAuthorizationError) {
        return c.json({ error: 'Unknown or unauthorized automation reference' }, 400);
      }
      if (error instanceof ConfigPolicyCodeAuthoringError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof WarrantyConsentError) {
        return c.json({ error: error.message, code: WARRANTY_CONSENT_REFUSAL.code }, 400);
      }
      if (error instanceof SecurityAgentsLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof OemUpdatesLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof PatchBitLockerLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof PamLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof BackupDestinationNotInOrgError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      if (isMonitorNotAttachableDbError(error)) {
        return c.json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
      }
      throw error;
    }

    if (!link) {
      return c.json({ error: `Feature type "${data.featureType}" already linked to this policy` }, 409);
    }

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'config_policy.feature_link.add',
      resourceType: 'configuration_policy',
      resourceId: id,
      resourceName: policy.name,
      details: { featureType: data.featureType, featurePolicyId: data.featurePolicyId },
    });
    invalidateRemoteAccessCacheFor(data.featureType);

    return c.json(withoutFeatureLinkAuthority(link), 201);
  }
);

// PATCH /:id/features/:linkId — update a feature link
featureLinkRoutes.patch(
  '/:id/features/:linkId',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', linkIdParamSchema),
  zValidator('json', updateFeatureLinkSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id, linkId } = c.req.valid('param');
    const data = c.req.valid('json');

    const policy = await getConfigPolicy(id, auth);
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    // Same all-orgs blast radius as the POST gate above.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const existingLink = policy.featureLinks.find((l: any) => l.id === linkId);

    if (!existingLink) {
      // Public listings omit retired links; look up only their identity after
      // policy authorization so stale clients receive the retirement pointer.
      const retiredLink = await getRetiredFeatureLink(id, linkId);
      if (retiredLink) return c.json(RETIRED_FEATURE_TYPE_GONE(retiredLink.featureType), 410);
      return c.json({ error: 'Feature link not found' }, 404);
    }

    if (isRetiredConfigFeatureType(existingLink.featureType)) {
      return c.json(RETIRED_FEATURE_TYPE_GONE(existingLink.featureType), 410);
    }

    // PAM: changing the link's settings (or switching it off) needs
    // pam.manage_policy + MFA, the same as adding it.
    const changesPamLink = existingLink.featureType === 'pam';
    if (changesPamLink) {
      const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Helper branding (Phase 2): replacement blob, validated and partner/org-only.
    if (existingLink.featureType === 'helper' && data.inlineSettings !== undefined) {
      if (data.inlineSettings !== null) {
        const parsed = helperInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) return c.json(zodValidationErrorBody('Invalid helper settings', parsed.error), 400);
        data.inlineSettings = parsed.data;
      }
      const brandingErr = brandingWriteError(data.inlineSettings, (await listAssignments(id)).map((a) => a.level));
      if (brandingErr) return c.json({ error: brandingErr.error, details: brandingErr.details }, brandingErr.status);
    }

    // Same gate as the POST route (#5511 W02, D4). `data.inlineSettings` is the
    // whole replacement blob (warranty updates are replace, not merge — D5), so
    // the request predicate reads the post-write state directly.
    if (existingLink.featureType === 'warranty' && warrantyHpCmslRequested(data.inlineSettings)) {
      const gate = checkHpCmslWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined, {
        // Hidden-feature rule: the stored link already delivers collection, so this write keeps it on.
        newlyEnables: !warrantyLinkEnablesCollection([existingLink]),
      });
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Same auto-quarantine gate as POST. Only a settings write re-stamps (or
    // clears) the stored authority; a featurePolicyId-only edit leaves it.
    const securitySettingsWrite = existingLink.featureType === 'security' && data.inlineSettings !== undefined;
    let securityAuthority: SensitiveDataAuthorityValues | null = null;
    if (securitySettingsWrite) {
      const gate = checkSecurityQuarantineWrite(
        auth,
        c.get('permissions') as UserPermissions | undefined,
        { orgId: policy.orgId, partnerId: policy.partnerId },
        data.inlineSettings,
      );
      if (!gate.allowed) return c.json(gate.body, 403);
      securityAuthority = gate.executionAuthority;
      const ruleSets = await checkSecurityRuleSetsWrite(
        { orgId: policy.orgId, partnerId: policy.partnerId },
        data.inlineSettings,
      );
      if (!ruleSets.ok) return c.json(ruleSets.body, ruleSets.status);
    }

    // #6960: same checks as POST, applied to whichever fields this PATCH sends.
    const securityAgentsWrite = existingLink.featureType === 'security_agents';
    let securityAgentsArmAuthorized = false;
    if (securityAgentsWrite) {
      securityAgentsArmAuthorized = mayArmSecurityAgents(auth, c.get('permissions') as UserPermissions | undefined);
      const check = checkSecurityAgentsLinkWrite({
        featurePolicyId: data.featurePolicyId,
        inlineSettings: data.inlineSettings,
        armAuthorized: securityAgentsArmAuthorized,
      });
      if (!check.ok) return c.json(check.refusal.body, check.refusal.status);
      if (data.inlineSettings !== undefined) data.inlineSettings = check.inlineSettings;
    }

    // #11070: same checks as POST, compared with the stored link.
    const oemUpdatesWrite = existingLink.featureType === 'oem_updates';
    let oemUpdatesArmAuthorized = false;
    if (oemUpdatesWrite) {
      oemUpdatesArmAuthorized = mayArmOemUpdates(auth, c.get('permissions') as UserPermissions | undefined);
      const check = checkOemUpdatesLinkWrite({
        featurePolicyId: data.featurePolicyId,
        previous: existingLink.inlineSettings ?? null,
        next: data.inlineSettings,
        armAuthorized: oemUpdatesArmAuthorized,
      });
      if (!check.ok) return c.json(check.refusal.body, check.refusal.status);
      if (data.inlineSettings !== undefined) data.inlineSettings = check.inlineSettings;
    }

    // #13202: same gate as POST, compared with the stored link. A
    // featurePolicyId-only edit sends no settings and turns nothing on.
    const patchWrite = existingLink.featureType === 'patch';
    let patchBitLockerArmAuthorized = false;
    if (patchWrite) {
      const gate = checkPatchBitLockerArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      patchBitLockerArmAuthorized = gate.allowed;
      if (!gate.allowed && patchBitLockerTurnsOn(existingLink.inlineSettings ?? null, data.inlineSettings)) {
        return c.json(gate.body, 403);
      }
    }

    // Same gate as POST, compared with the stored link: only a write that makes
    // devices do something they were not already doing needs devices:execute.
    // A featurePolicyId-only edit changes nothing the runtime reads.
    if (existingLink.featureType === 'automation' && data.inlineSettings !== undefined) {
      const gate = await checkAutomationLinkWrite(
        auth,
        c.get('permissions') as UserPermissions | undefined,
        existingLink.inlineSettings ?? null,
        data.inlineSettings,
      );
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    if (existingLink.featureType === 'containment') {
      if (data.featurePolicyId) {
        return c.json({ error: 'containment is inline-only; featurePolicyId must not be set' }, 400);
      }
      if (data.inlineSettings !== undefined) {
        const parsed = containmentInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(zodValidationErrorBody('Invalid containment settings', parsed.error), 400);
        }
        data.inlineSettings = parsed.data;
      }
    }

    if (existingLink.featureType === 'wake_on_lan') {
      if (data.featurePolicyId) {
        return c.json({ error: 'wake_on_lan is inline-only; featurePolicyId must not be set' }, 400);
      }
      if (data.inlineSettings !== undefined) {
        const parsed = wakeOnLanInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(zodValidationErrorBody('Invalid wake on LAN settings', parsed.error), 400);
        }
        data.inlineSettings = parsed.data;
      }
    }

    if (data.featurePolicyId !== undefined && data.featurePolicyId !== null) {
      // Same partner-linkable exception as the POST route above.
      if (policy.orgId === null && !PARTNER_LINKABLE_FEATURE_TYPES.has(existingLink.featureType as any)) {
        return c.json({ error: 'Cannot link an org-scoped feature policy to a partner-owned policy' }, 400);
      }
      const validation = await validateFeaturePolicyExists(
        existingLink.featureType as any,
        data.featurePolicyId,
        { orgId: policy.orgId, partnerId: policy.partnerId }
      );
      if (!validation.valid) {
        return c.json({ error: validation.error }, 400);
      }
    }

    // Same as POST: repointing a software_policy link at a policy whose
    // executable rules are in force needs pam.manage_policy, and at one that
    // uninstalls or installs software by itself devices.execute.
    if (
      existingLink.featureType === 'software_policy'
      && data.featurePolicyId !== undefined
      && await linkChangeBringsExecutableRules(data.featurePolicyId, existingLink.featurePolicyId ?? null)
    ) {
      const gate = checkExecutableRulesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }
    const softwareChange = existingLink.featureType === 'software_policy'
      && data.featurePolicyId !== undefined
      && await newLinkSoftwareChange(data.featurePolicyId, existingLink.featurePolicyId ?? null);
    if (softwareChange) {
      const gate = checkAutomaticSoftwareChangeAllowed(auth, c.get('permissions') as UserPermissions | undefined, softwareChange);
      if (!gate.allowed) return c.json(gate.body, 403);
    }
    // Keeping the reference the read above found is exempt only while the row
    // still names it: the write re-judges against the link it locks
    // (onLockedPrevious below) and refuses before anything is written.
    let lockedSoftwarePolicyRefusal: { error: string; code: string } | null = null;
    if (
      existingLink.featureType === 'software_policy'
      && data.featurePolicyId !== undefined
      && data.featurePolicyId === (existingLink.featurePolicyId ?? null)
    ) {
      const perms = c.get('permissions') as UserPermissions | undefined;
      const rulesGate = checkExecutableRulesArmAllowed(auth, perms);
      if (!rulesGate.allowed && await linkBringsExecutableRules(data.featurePolicyId)) {
        lockedSoftwarePolicyRefusal = rulesGate.body;
      } else {
        const change = await linkSoftwareChange(data.featurePolicyId);
        const changeGate = change && checkAutomaticSoftwareChangeAllowed(auth, perms, change);
        if (changeGate && !changeGate.allowed) lockedSoftwarePolicyRefusal = changeGate.body;
      }
    }

    if (data.inlineSettings) {
      if (existingLink.featureType === 'patch') {
        const parsed = patchInlineSettingsSchema.safeParse(data.inlineSettings ?? {});
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid patch settings', parsed.error),
            400
          );
        }
      }
      if (existingLink.featureType === 'backup') {
        // PATCH may keep the existing profile reference (featurePolicyId
        // omitted) or change/clear it — resolve against the effective value.
        const effectiveFeaturePolicyId =
          data.featurePolicyId !== undefined
            ? data.featurePolicyId
            : existingLink.featurePolicyId;
        const profileLinked = await isBackupProfileReference(effectiveFeaturePolicyId);
        const schema = profileLinked
          ? backupProfileLinkedInlineSettingsSchema
          : backupInlineSettingsSchema;
        const parsed = schema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid backup settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'pam') {
        const parsed = pamInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid pam settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      // #6312 — same gate on the update site; see the POST branch above.
      if (existingLink.featureType === 'maintenance') {
        const parsed = maintenanceInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid maintenance settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'device_lifecycle') {
        const parsed = deviceLifecycleInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid device lifecycle settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'warranty') {
        // Same ordering and reasoning as the POST route above (#5511 W02, D3).
        if (clientSuppliedWarrantyHpCmslConsent(data.inlineSettings)) {
          return c.json(WARRANTY_CONSENT_REFUSAL, 400);
        }
        const parsed = warrantyInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid warranty settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'remote_access') {
        const parsed = remoteAccessInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid remote access settings', parsed.error),
            400
          );
        }
        const rangeError = remoteAccessWriteRangeError(parsed.data);
        if (rangeError) return c.json({ error: rangeError }, 400);
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'onedrive_helper') {
        const parsed = onedriveHelperInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid onedrive_helper settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'monitors') {
        const parsed = monitorsInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid monitors settings', parsed.error),
            400
          );
        }
        // See the POST handler for why attachability is pre-checked rather
        // than caught from the deferred trigger.
        for (const item of parsed.data.items) {
          const monitor = await getMonitorDefinition(item.monitorId, auth);
          if (!monitor) {
            return c.json({ error: 'Unknown monitorId' }, 400);
          }
          if (!(await isMonitorAttachableToPolicy(item.monitorId, id))) {
            return c.json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
          }
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'automation') {
        const automationError = automationSettingsError(data.inlineSettings);
        if (automationError) return c.json(automationError, 400);
      }
      if (existingLink.featureType === 'hardware_monitoring') {
        const parsed = hardwareMonitoringInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid hardware monitoring settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'time_sync') {
        const parsed = timeSyncInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid time sync settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'workload_inventory') {
        const parsed = workloadInventoryInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid workload inventory settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'system_protection') {
        const parsed = systemProtectionInlineSettingsSchema.safeParse(data.inlineSettings);
        if (!parsed.success) {
          return c.json(
            zodValidationErrorBody('Invalid system protection settings', parsed.error),
            400
          );
        }
        data.inlineSettings = parsed.data;
      }
      if (existingLink.featureType === 'compliance') {
        const refusal = complianceNamesRefusal(data.inlineSettings);
        if (refusal) return c.json(refusal, 400);
      }
    }

    let updated;
    // The audit's old values: the link as the update read it under its row
    // lock, not the read above, which another writer may have changed since.
    let lockedPrevious: Record<string, unknown> | undefined;
    const onLockedPrevious = (previous: Record<string, unknown>) => {
      if (lockedSoftwarePolicyRefusal && (previous.featurePolicyId ?? null) !== data.featurePolicyId) {
        throw new LockedLinkWriteRefusal(lockedSoftwarePolicyRefusal);
      }
      lockedPrevious = previous;
    };
    try {
      updated = securitySettingsWrite
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            executionAuthority: securityAuthority,
            onLockedPrevious,
          })
        : securityAgentsWrite
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            securityAgentsArmAuthorized,
            onLockedPrevious,
          })
        : oemUpdatesWrite
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            oemUpdatesArmAuthorized,
            onLockedPrevious,
          })
        : patchWrite
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            patchBitLockerArmAuthorized,
            onLockedPrevious,
          })
        : isCodeRunningFeatureType(existingLink.featureType)
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined),
            onLockedPrevious,
          })
        : changesPamLink
        ? await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, {
            codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined),
            onLockedPrevious,
          })
        : await updateFeatureLink(linkId, data, id, { userId: auth.user.id }, undefined, { onLockedPrevious });
    } catch (error) {
      if (error instanceof LockedLinkWriteRefusal) {
        return c.json(error.body, 403);
      }
      if (error instanceof AutomationTriggerError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      if (error instanceof AutomationValidationError) {
        return c.json({ error: error.message }, 400);
      }
      if (error instanceof ScheduleTimeZoneError) {
        return c.json(scheduleTimeZoneErrorBody('Invalid schedule', error.path), 400);
      }
      if (error instanceof AutomationReferenceAuthorizationError) {
        return c.json({ error: 'Unknown or unauthorized automation reference' }, 400);
      }
      if (error instanceof ConfigPolicyCodeAuthoringError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof WarrantyConsentError) {
        return c.json({ error: error.message, code: WARRANTY_CONSENT_REFUSAL.code }, 400);
      }
      if (error instanceof SecurityAgentsLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof OemUpdatesLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof PatchBitLockerLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof PamLinkWriteError) {
        return c.json(error.body, error.status);
      }
      if (error instanceof BackupDestinationNotInOrgError) {
        return c.json({ error: error.message, code: error.code }, 400);
      }
      if (isMonitorNotAttachableDbError(error)) {
        return c.json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
      }
      throw error;
    }
    if (!updated) return c.json({ error: 'Feature link not found' }, 404);

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'config_policy.feature_link.update',
      resourceType: 'configuration_policy',
      resourceId: id,
      resourceName: policy.name,
      details: featureLinkUpdateAuditDetails(
        linkId,
        lockedPrevious ? { ...lockedPrevious, featureType: existingLink.featureType } : existingLink,
        updated,
        data,
      ),
    });
    invalidateRemoteAccessCacheFor(existingLink.featureType);

    return c.json(withoutFeatureLinkAuthority(updated));
  }
);

// DELETE /:id/features/:linkId — remove a feature link
featureLinkRoutes.delete(
  '/:id/features/:linkId',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', linkIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id, linkId } = c.req.valid('param');

    const policy = await getConfigPolicy(id, auth);
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    // Same all-orgs blast radius as the POST/PATCH gates above.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const existingLink = policy.featureLinks.find((l: any) => l.id === linkId);
    if (!existingLink) return c.json({ error: 'Feature link not found' }, 404);

    // PAM: removing the link changes elevation capture on every device the
    // policy reaches (for a child, its parent's link takes over), so it needs
    // pam.manage_policy + MFA, the same as adding it.
    if (existingLink.featureType === 'pam') {
      const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #5511 W02 (contract D4/D5): deleting a warranty link is normally a pure
    // revocation and stays ungated — but with a parent that COLLECTS, this
    // delete does not end collection, it reverts to the parent's link and
    // starts it. Fails CLOSED when the parent is set but could not be resolved
    // (`parentPolicy` null): "can't tell" must not read as "no parent".
    const revertStartsHpCmslCollection = existingLink.featureType === 'warranty'
      && overrideDeleteStartsHpCmslCollection(policy);
    if (revertStartsHpCmslCollection) {
      const gate = checkHpCmslWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Deleting a software_policy override reverts to the parent's link; when
    // that names another software policy whose executable rules are in force
    // (or the parent cannot be resolved), it needs pam.manage_policy, and when
    // that one uninstalls or installs software by itself, devices.execute.
    if (
      existingLink.featureType === 'software_policy'
      && await linkChangeBringsExecutableRules(inheritedSoftwarePolicyLink(policy), existingLink.featurePolicyId ?? null)
    ) {
      const gate = checkExecutableRulesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }
    const softwareChange = existingLink.featureType === 'software_policy'
      && await newLinkSoftwareChange(inheritedSoftwarePolicyLink(policy), existingLink.featurePolicyId ?? null);
    if (softwareChange) {
      const gate = checkAutomaticSoftwareChangeAllowed(auth, c.get('permissions') as UserPermissions | undefined, softwareChange);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #11070: deleting an override reverts the policy to its parent's vendor
    // updates link. When that revert arms beyond the override, it is arming
    // through a second door. Fails CLOSED on an unresolved parent.
    if (existingLink.featureType === 'oem_updates' && overrideDeleteArmsOemUpdates(policy)) {
      const gate = checkOemUpdatesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #13202: deleting a patch override reverts the policy to its parent's patch
    // link. When that has BitLocker suspension on and the override did not, it
    // turns it on through a second door. Fails CLOSED on an unresolved parent.
    if (existingLink.featureType === 'patch' && overrideDeleteArmsPatchBitLocker(policy)) {
      const gate = checkPatchBitLockerArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Security agents: deleting an override reverts the policy to its parent's
    // security_agents link. When that revert installs a vendor (or reaches a
    // platform) the override did not, it arms installs through a second door.
    // Fails CLOSED on an unresolved parent.
    if (existingLink.featureType === 'security_agents' && overrideDeleteArmsSecurityAgents(policy)) {
      const gate = checkSecurityAgentsArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #13622 (Strix, round 2): the same door for automations. Deleting an own
    // automation link reverts to the parent's; when that has this policy's
    // devices run a device-acting automation the override did not, it needs
    // devices:execute + MFA. Fails CLOSED on an unresolved parent.
    if (existingLink.featureType === 'automation' && await automationOverrideDeleteActsBeyond(policy)) {
      const gate = checkAutomationReachAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Removing a child's own automation or compliance link hands that type to
    // its parent's link: code that link runs needs the caller's authority to
    // author it (the shared check in removeFeatureLink).
    let deleted: Awaited<ReturnType<typeof removeFeatureLink>>;
    try {
      deleted = await removeFeatureLink(linkId, id, {
        codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined),
      });
    } catch (error) {
      if (error instanceof ConfigPolicyCodeAuthoringError) return c.json(error.body, error.status);
      if (error instanceof PamLinkWriteError) return c.json(error.body, error.status);
      throw error;
    }
    if (!deleted) return c.json({ error: 'Feature link not found' }, 404);

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'config_policy.feature_link.remove',
      resourceType: 'configuration_policy',
      resourceId: id,
      resourceName: policy.name,
      details: { linkId, featureType: deleted.featureType },
    });
    invalidateRemoteAccessCacheFor(deleted.featureType);

    return c.json(deleted.kept ? { success: true, kept: true, reason: deleted.reason } : { success: true });
  }
);

/**
 * Write-time range check for `maxSessionDurationHours`.
 *
 * Deliberately NOT expressed in the shared Zod schema
 * (`remoteAccessInlineSettingsSchema` stays `min(0).max(168)`): a parse failure
 * there discards the WHOLE settings blob — the resolver falls back to DEFAULTS,
 * `configurationPolicy.ts` throws, and these routes 400 — so tightening it
 * would turn every legacy policy that stored `0` into a silent re-enable of
 * every other remote-access gate the policy meant to close. Reads clamp
 * (`clampSettings`); only WRITES are refused, so an author cannot store a new
 * out-of-range value.
 */
function remoteAccessWriteRangeError(
  settings: { maxSessionDurationHours?: number } | undefined,
): string | null {
  const value = settings?.maxSessionDurationHours;
  if (value === undefined) return null;
  if (
    !Number.isInteger(value)
    || value < MIN_MAX_SESSION_DURATION_HOURS
    || value > MAX_MAX_SESSION_DURATION_HOURS
  ) {
    return (
      `maxSessionDurationHours must be a whole number of hours between `
      + `${MIN_MAX_SESSION_DURATION_HOURS} and ${MAX_MAX_SESSION_DURATION_HOURS}. `
      + 'Remote desktop sessions are capped at 12 hours and "unlimited" (0) is no longer supported.'
    );
  }
  return null;
}
