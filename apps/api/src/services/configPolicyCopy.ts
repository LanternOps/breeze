/**
 * Copy a configuration policy (#12309, #11776; plan W05b K1), to the same owner
 * or to another organization or the MSP.
 *
 * WHAT A COPY IS
 *  - A new policy, always `inactive`, with no assignments: the body cannot say
 *    otherwise (`copyConfigPolicySchema` has neither field).
 *  - The source's OWN feature links. Inline settings are copied; a linked item
 *    (an update ring, a software policy, a monitor, a script) is referenced, not
 *    cloned (#12309's safer default). Inherited links are not copied: the copy's
 *    own parent, if any, supplies them.
 *  - A link the new owner cannot carry is left behind and listed in `dropped`
 *    with a reason code (owner decision Q2). The copy is not refused for it.
 *    An organization copying an MSP-managed policy also leaves behind every
 *    link whose MSP-kept values its read withheld (`protected_values_withheld`).
 *
 * ONE PLAN, TWO MODES. `planCopy` decides every link, read-only, before the
 * mode is looked at. A dry run returns that plan; a real run writes exactly its
 * `carried` links. So the dry run and the real run produce the same `dropped`
 * list by construction. A write-time failure rolls the whole copy back and is an
 * error; it never adds to `dropped`.
 *
 * WHO MAY COPY (each check in this order, so no answer is an oracle)
 *  1. `canMutateOrgWideGovernance`: a site-restricted caller cannot create a
 *     policy at all.
 *  2. The source is read with the READ predicate (`getConfigPolicy(…, { access:
 *     'read' })`): a source the caller cannot read is a 404, as on `GET /:id`.
 *  3. The new owner comes from the body and is checked here, never trusted:
 *     write access to that organization, or `canManagePartnerWidePolicies` for
 *     the MSP. A copy stays under the source's MSP.
 *  4. The parent, as on create: readable, compatible with the new owner, and
 *     the create's HP CMSL, vendor-update, security-agent, PAM, automation and
 *     executable-rules gates for a parent that arms or carries them.
 *  5. Each carried link re-runs the write's arming gates for this caller:
 *     auto-quarantine, security agents, vendor updates, PAM settings
 *     (pam.manage_policy with MFA), a software policy link whose executable
 *     rules are in force (pam.manage_policy with MFA), scripts:execute for an
 *     automation or compliance link that runs a script or a command, and
 *     devices:execute with MFA for an automation link that deploys software. A
 *     refusal there is a 403 in both modes: it is about the caller, not the
 *     owner. The
 *     auto-quarantine authority is stamped from this session, never carried.
 *
 * HP LICENCE CONSENT. A copy never records acceptance of HP's licence on
 * anyone's behalf: the copier is never shown it. The warranty link is carried
 * with its alert settings and `hpCmsl: { enabled: false }` and no consent, the
 * state the editor shows before anyone accepts the licence, and the write gets
 * no consent actor, so it cannot stamp one. Both modes list it in `notices`
 * (`consent_required`). Because the copy's own link arms nothing, the per-link
 * HP gate does not apply; the parent's HP gate in step 4 still does.
 *
 * WHY A REASON IS A CODE. `dropped` is shown to the caller, so it never carries
 * a validator's text (those name ids) or anything about the linked item. A
 * missing item and another tenant's item get the same code.
 *
 * TENANCY. Every read runs in the caller's request context. The writes run in
 * one `withDbTransaction`, with the catch outside it, through the same
 * `createConfigPolicy` and `addFeatureLink` every other writer uses.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  assertConfigPolicyCodeAuthoringAllowed,
  codeAuthorityFor,
  ConfigPolicyCodeAuthoringError,
} from './configPolicyCodeAuthoring';
import {
  ORG_SCOPED_ONLY_FEATURE_TYPES,
  type ConfigFeatureType,
} from '@breeze/shared';
import {
  securityAgentsInlineSettingsSchema,
  warrantyHpCmslRequested,
  type ConfigPolicyCopyDropReason,
  type ConfigPolicyCopyNoticeCode,
  type CopyConfigPolicyInput,
} from '@breeze/shared/validators';
import { db, withDbTransaction } from '../db';
import { backupConfigs } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { UserPermissions } from './permissions';
import {
  addFeatureLink,
  createConfigPolicy,
  getConfigPolicy,
  parentPolicyArmsOemUpdates,
  parentPolicyArmsPatchBitLocker,
  parentPolicyArmsSecurityAgents,
  parentPolicyCarriesPamLink,
  parentPolicyEnablesHpCmslCollection,
  parentPolicyRunsDeviceActingAutomation,
  parentPolicyBringsExecutableRules,
  validateFeaturePolicyExists,
  featureLinkSettingsWritable,
  BackupDestinationNotInOrgError,
  ComplianceItemNameTooLongError,
  ComplianceRegistryPathNotCollectedError,
  DuplicateComplianceItemNameError,
  WarrantyConsentError,
  PamLinkWriteError,
  PARTNER_LINKABLE_FEATURE_TYPES,
  type FeatureLinkWriteOptions,
} from './configurationPolicy';
import { checkPamLinkWriteAllowed } from '../routes/configurationPolicies/pamLinkGate';
import {
  checkExecutableRulesArmAllowed,
  linkBringsExecutableRules,
} from '../routes/configurationPolicies/executableRulesGate';
import { checkAutomaticSoftwareChangeAllowed, linkSoftwareChange } from '../routes/configurationPolicies/automaticSoftwareChangeGate';
import { parentPolicySoftwareChange } from './configPolicyAutomaticSoftwareChange';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { InvalidParentPolicyError, isCompatibleParent } from './configPolicyOwnership';
import { resolvePartnerIdForOrg } from '../routes/patches/helpers';
import { getMonitorDefinition } from './monitors/monitorService';
import { isMonitorAttachableToOwner } from './monitors/monitorAttachability';
import { normalizeAutomationActions, resolveAutomationReferencesForOwner, type AutomationAction } from './automationRuntime';
import { AutomationReferenceAuthorizationError } from './automationReferenceAuthorization';
import { brandingWriteError } from './helperBranding';
import { checkSecurityRuleSetsWrite } from '../routes/configurationPolicies/securityRuleSetGate';
import { checkSecurityQuarantineWrite } from '../routes/configurationPolicies/securityQuarantineGate';
import { checkHpCmslWriteAllowed } from '../routes/configurationPolicies/hpCmslGate';
import { checkSecurityAgentsArmAllowed, mayArmSecurityAgents } from '../routes/configurationPolicies/securityAgentsGate';
import {
  automationWriteActsOnDevicesBeyond,
  checkAutomationExecuteAllowed,
  checkAutomationReachAllowed,
} from '../routes/configurationPolicies/automationExecuteGate';
import {
  checkOemUpdatesArmAllowed,
  mayArmOemUpdates,
  oemUpdatesPreviousForWrite,
} from '../routes/configurationPolicies/oemUpdatesGate';
import {
  checkPatchBitLockerArmAllowed,
  patchBitLockerPreviousForWrite,
} from '../routes/configurationPolicies/patchBitLockerGate';
import { patchBitLockerTurnsOn, PatchBitLockerLinkWriteError } from './patchBitLockerLinkWrite';
import { checkSecurityAgentsLinkWrite, SecurityAgentsLinkWriteError } from './securityAgents/securityAgentsLinkWrite';
import { checkOemUpdatesLinkWrite, OemUpdatesLinkWriteError } from './oemUpdates/oemUpdatesLinkWrite';
import { readOwnerCatalog } from './securityAgents/managedPolicyOwnerCatalog';
import { desiredManagedPolicy } from './securityAgents/managedPolicyGenerator';
import { featureLinkValuesWithheld } from './configPolicyLinkProjection';

export type ConfigPolicyCopyDrop = { featureType: ConfigFeatureType; reason: ConfigPolicyCopyDropReason };

/** A carried feature whose state differs from the source's (see the header). */
export type ConfigPolicyCopyNotice = { featureType: ConfigFeatureType; code: ConfigPolicyCopyNoticeCode };

export type ConfigPolicyCopyResult =
  | { dryRun: true; carried: ConfigFeatureType[]; dropped: ConfigPolicyCopyDrop[]; notices: ConfigPolicyCopyNotice[] }
  | { dryRun: false; policyId: string; orgId: string | null; dropped: ConfigPolicyCopyDrop[]; notices: ConfigPolicyCopyNotice[] };

/** A refusal the route returns as is: `status` and a JSON `body`. */
export class ConfigPolicyCopyRefusedError extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === 'string' ? body.error : 'Copy refused');
    this.name = 'ConfigPolicyCopyRefusedError';
  }
}

type CopyOwner = { orgId: string; partnerId: null } | { orgId: null; partnerId: string };

type SourceLink = { featureType: string; featurePolicyId?: string | null; inlineSettings?: unknown };

type CarriedLink = {
  featureType: ConfigFeatureType;
  featurePolicyId: string | null;
  inlineSettings: unknown;
  options: FeatureLinkWriteOptions;
  notice?: ConfigPolicyCopyNoticeCode;
};

type PlanContext = {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  owner: CopyOwner;
  /** The source policy's organization; null for an MSP-managed source. */
  sourceOrgId: string | null;
  /** The new parent's own links (for vendor updates, the link in effect). */
  parent: { id: string; featureLinks: ReadonlyArray<SourceLink> } | null;
};

type LinkDecision = { carry: CarriedLink } | { drop: ConfigPolicyCopyDropReason };

const refuse = (status: 400 | 403 | 404, body: Record<string, unknown>) => new ConfigPolicyCopyRefusedError(status, body);
const ACCESS_DENIED = { error: 'Access to this organization denied' };
const invalidParent = () => {
  const err = new InvalidParentPolicyError();
  return refuse(400, { error: err.code, message: err.message });
};

function gate(result: { allowed: true } | { allowed: false; body: Record<string, unknown> }): void {
  if (!result.allowed) throw refuse(403, result.body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A deep copy, so the plan never shares an object with the source's read. */
function cloneSettings(value: unknown): unknown {
  return value === undefined || value === null ? null : structuredClone(value);
}

export async function copyConfigPolicy(
  auth: AuthContext,
  sourceId: string,
  input: CopyConfigPolicyInput,
  opts: { permissions?: UserPermissions } = {},
): Promise<ConfigPolicyCopyResult> {
  if (!canMutateOrgWideGovernance(auth)) throw refuse(403, { error: SITE_CEILING_WRITE_DENIED_MESSAGE });

  const source = await getConfigPolicy(sourceId, auth, { access: 'read' });
  if (!source) throw refuse(404, { error: 'Configuration policy not found' });

  const { owner, ownerPartnerId } = await resolveCopyOwner(auth, input);

  const sourcePartnerId = source.partnerId ?? (source.orgId ? await resolvePartnerIdForOrg(source.orgId) : null);
  if (!sourcePartnerId || sourcePartnerId !== ownerPartnerId) {
    throw refuse(400, {
      error: 'A copy stays under the MSP that manages the source policy.',
      code: 'COPY_ACROSS_MSPS',
    });
  }

  // Omitted keeps the source's parent; null copies with none.
  const parentId = input.parentPolicyId === undefined ? source.parentPolicyId ?? null : input.parentPolicyId;
  let parent: PlanContext['parent'] = null;
  if (parentId) {
    // The same rule as create: a parent the caller cannot read and a parent the
    // new owner may not inherit from are one 400, so neither is an oracle.
    const row = await getConfigPolicy(parentId, auth, { access: 'read' });
    if (
      !row
      || !isCompatibleParent(
        { orgId: owner.orgId, partnerId: owner.partnerId, orgPartnerId: owner.orgId ? ownerPartnerId : null },
        { id: row.id, orgId: row.orgId, partnerId: row.partnerId, parentPolicyId: row.parentPolicyId },
      )
    ) {
      throw invalidParent();
    }
    // The create's doors (#5511 D4, #11070, #13622): a child of an armed parent is armed.
    if (await parentPolicyEnablesHpCmslCollection(parentId)) gate(checkHpCmslWriteAllowed(auth, opts.permissions));
    if (await parentPolicyArmsOemUpdates(parentId)) gate(checkOemUpdatesArmAllowed(auth, opts.permissions));
    // #13202: a child inherits its parent's patch link whole, BitLocker suspension included.
    if (await parentPolicyArmsPatchBitLocker(parentId)) gate(checkPatchBitLockerArmAllowed(auth, opts.permissions));
    if (await parentPolicyArmsSecurityAgents(parentId)) gate(checkSecurityAgentsArmAllowed(auth, opts.permissions));
    // A child inherits its parent's pam link whole (pam.manage_policy + MFA).
    if (await parentPolicyCarriesPamLink(parentId)) gate(checkPamLinkWriteAllowed(auth, opts.permissions));
    if (await parentPolicyRunsDeviceActingAutomation(parentId)) gate(checkAutomationReachAllowed(auth, opts.permissions));
    parent = { id: row.id, featureLinks: row.featureLinks as ReadonlyArray<SourceLink> };
  }

  const plan = await planCopy(
    { auth, permissions: opts.permissions, owner, sourceOrgId: source.orgId ?? null, parent },
    source.featureLinks as ReadonlyArray<SourceLink>,
  );

  // A child with no software_policy link of its own inherits its parent's
  // whole (pam.manage_policy + MFA when that software policy's executable
  // rules are in force, devices.execute + MFA when it uninstalls or installs
  // software by itself). A copy that carries its own link overrides it; the carried link
  // was judged in the plan. Before either mode returns.
  if (parentId && !plan.carried.some((link) => link.featureType === 'software_policy')) {
    if (await parentPolicyBringsExecutableRules(parentId)) gate(checkExecutableRulesArmAllowed(auth, opts.permissions));
    const softwareChange = await parentPolicySoftwareChange(parentId);
    if (softwareChange) gate(checkAutomaticSoftwareChangeAllowed(auth, opts.permissions, softwareChange));
  }

  // From the plan, like `dropped`, so both modes say the same.
  const notices: ConfigPolicyCopyNotice[] = plan.carried.flatMap((link) => (
    link.notice ? [{ featureType: link.featureType, code: link.notice }] : []
  ));

  if (input.dryRun) {
    return { dryRun: true, carried: plan.carried.map((link) => link.featureType), dropped: plan.dropped, notices };
  }

  const policyId = await writeCopy(auth, owner, {
    name: input.name,
    description: source.description ?? undefined,
    parentPolicyId: parentId,
  }, plan.carried);
  return { dryRun: false, policyId, orgId: owner.orgId, dropped: plan.dropped, notices };
}

/**
 * The new owner, from the body, checked against this caller. Mirrors the
 * create route's rules, except that an organization caller naming another
 * organization is refused rather than silently ignored.
 */
async function resolveCopyOwner(
  auth: AuthContext,
  input: CopyConfigPolicyInput,
): Promise<{ owner: CopyOwner; ownerPartnerId: string }> {
  if (input.ownerScope === 'partner') {
    // The partner is the caller's own, never a client value.
    if (!auth.partnerId || auth.scope === 'organization') {
      throw refuse(403, { error: 'Partner-wide policies require partner scope' });
    }
    // A partner user with access to only some organizations cannot create a
    // policy that reaches all of them.
    if (!canManagePartnerWidePolicies(auth)) throw refuse(403, { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    return { owner: { orgId: null, partnerId: auth.partnerId }, ownerPartnerId: auth.partnerId };
  }

  let orgId = input.orgId;
  if (auth.scope === 'organization') {
    if (!auth.orgId) throw refuse(403, { error: 'Organization context required' });
    if (orgId && orgId !== auth.orgId) throw refuse(403, ACCESS_DENIED);
    orgId = auth.orgId;
  } else if (auth.scope === 'partner') {
    if (!orgId) {
      const accessible = auth.accessibleOrgIds ?? [];
      const [only] = accessible;
      if (accessible.length !== 1 || !only) {
        throw refuse(400, {
          error: accessible.length === 0
            ? 'No accessible organization to own this policy'
            : 'orgId is required when the partner has multiple organizations',
        });
      }
      orgId = only;
    }
    if (!auth.canAccessOrg(orgId)) throw refuse(403, ACCESS_DENIED);
  } else if (auth.scope === 'system') {
    if (!orgId) throw refuse(400, { error: 'orgId is required' });
  } else {
    throw refuse(403, ACCESS_DENIED);
  }

  const ownerPartnerId = await resolvePartnerIdForOrg(orgId);
  if (!ownerPartnerId) throw refuse(404, { error: 'Organization not found' });
  return { owner: { orgId, partnerId: null }, ownerPartnerId };
}

async function planCopy(
  ctx: PlanContext,
  links: ReadonlyArray<SourceLink>,
): Promise<{ carried: CarriedLink[]; dropped: ConfigPolicyCopyDrop[] }> {
  const carried: CarriedLink[] = [];
  const dropped: ConfigPolicyCopyDrop[] = [];
  // In feature-type order: the links are read with no ORDER BY, and the dry
  // run and the real run must list the same features in the same order.
  const ordered = [...links].sort((a, b) => (a.featureType < b.featureType ? -1 : a.featureType > b.featureType ? 1 : 0));
  // Sequential on purpose: some checks open a savepoint, which must never run
  // beside siblings in a Promise.all.
  for (const link of ordered) {
    const featureType = link.featureType as ConfigFeatureType;
    const decision = await planLink(ctx, featureType, link);
    if ('drop' in decision) dropped.push({ featureType, reason: decision.drop });
    else carried.push(decision.carry);
  }
  return { carried, dropped };
}

async function planLink(ctx: PlanContext, featureType: ConfigFeatureType, link: SourceLink): Promise<LinkDecision> {
  const { auth, permissions, owner } = ctx;
  const partnerOwned = owner.orgId === null;

  // An organization reads an MSP-managed source through the display-safe
  // projection (configPolicyLinkProjection.ts). A link that lost values there
  // is not copied: the copy must not hold a half-feature (a command action
  // with no command), and the withheld values never reach a policy the
  // organization can read.
  if (featureLinkValuesWithheld(link)) return { drop: 'protected_values_withheld' };

  // An org-only feature (OneDrive Helper) cannot live on an MSP-managed policy.
  if (partnerOwned && ORG_SCOPED_ONLY_FEATURE_TYPES.has(featureType)) return { drop: 'org_only_feature' };

  // The linked item, validated for the NEW owner exactly as a link write is.
  const featurePolicyId = link.featurePolicyId ?? null;
  if (featurePolicyId) {
    if (partnerOwned && !PARTNER_LINKABLE_FEATURE_TYPES.has(featureType)) return { drop: 'linked_item_unavailable' };
    const validation = await validateFeaturePolicyExists(featureType, featurePolicyId, owner);
    if (!validation.valid) return { drop: 'linked_item_unavailable' };
  }

  let inlineSettings = cloneSettings(link.inlineSettings);
  const options: FeatureLinkWriteOptions = {};
  // The last step for every carried link: the settings the write will store
  // must pass the write's own checks, or the dry run would say "carried" and
  // the real copy fail.
  const carry = (): LinkDecision => (featureLinkSettingsWritable(featureType, inlineSettings)
    ? { carry: { featureType, featurePolicyId, inlineSettings, options } }
    : { drop: 'settings_not_valid' });

  switch (featureType) {
    case 'monitors': {
      const items = isRecord(inlineSettings) && Array.isArray(inlineSettings.items) ? inlineSettings.items : [];
      for (const item of items) {
        const monitorId = isRecord(item) && typeof item.monitorId === 'string' ? item.monitorId : null;
        // A monitor this caller cannot see and one the new owner cannot attach
        // read the same: neither is described.
        if (!monitorId || !(await getMonitorDefinition(monitorId, auth))) return { drop: 'linked_item_unavailable' };
        if (!(await isMonitorAttachableToOwner(monitorId, owner))) return { drop: 'linked_item_unavailable' };
      }
      return carry();
    }

    case 'automation': {
      // A carried automation that runs a script or command or deploys software
      // is the copier's to authorize, as on the feature-link write: devices.execute + MFA.
      if (await automationWriteActsOnDevicesBeyond(null, inlineSettings)) gate(checkAutomationExecuteAllowed(auth, permissions));
      const items = isRecord(inlineSettings) && Array.isArray(inlineSettings.items) ? inlineSettings.items : [];
      const actions = items.flatMap((item) => normalizeAutomationActions(isRecord(item) ? item.actions ?? [] : []));
      if (!(await ownerMayUseReferences(owner, actions))) return { drop: 'linked_item_unavailable' };
      return (await copierMayAuthorCode(ctx, featureType, inlineSettings, options)) ? carry() : { drop: 'linked_item_unavailable' };
    }

    case 'compliance': {
      // Each remediation script and catalog package must be one the new owner
      // may use, by the same reference rule automations use.
      if (!(await ownerMayUseReferences(owner, complianceRemediationReferences(inlineSettings)))) {
        return { drop: 'linked_item_unavailable' };
      }
      return (await copierMayAuthorCode(ctx, featureType, inlineSettings, options)) ? carry() : { drop: 'linked_item_unavailable' };
    }

    case 'security': {
      const ruleSets = await checkSecurityRuleSetsWrite(owner, inlineSettings);
      if (!ruleSets.ok) {
        return { drop: ruleSets.body.code === 'YARA_RULE_SET_NOT_ATTACHABLE' ? 'linked_item_unavailable' : 'settings_not_valid' };
      }
      // Auto-quarantine moves files with no human in the loop: the copier must
      // hold devices.execute, and the authority stored is the copier's.
      const quarantine = checkSecurityQuarantineWrite(auth, permissions, owner, inlineSettings);
      if (!quarantine.allowed) throw refuse(403, quarantine.body);
      options.executionAuthority = quarantine.executionAuthority;
      return carry();
    }

    case 'backup': {
      const destinationConfigId = isRecord(inlineSettings) && typeof inlineSettings.destinationConfigId === 'string'
        ? inlineSettings.destinationConfigId
        : null;
      if (destinationConfigId) {
        // A destination holds credentials and is org-owned: an MSP-managed
        // policy cannot name one, and another organization's is not usable.
        if (!owner.orgId) return { drop: 'linked_item_unavailable' };
        const [destination] = await db
          .select({ id: backupConfigs.id })
          .from(backupConfigs)
          .where(and(eq(backupConfigs.id, destinationConfigId), eq(backupConfigs.orgId, owner.orgId)))
          .limit(1);
        if (!destination) return { drop: 'linked_item_unavailable' };
      }
      return carry();
    }

    case 'helper': {
      // A copy has no assignments, so only the branding values themselves can fail.
      if (brandingWriteError(inlineSettings, [])) return { drop: 'settings_not_valid' };
      // Settings with no `enabled` resolve to off (HELPER_DEFAULTS), but a new
      // link without it is created on (OD-11). Say off, so the copy keeps the
      // source's real state rather than deploying Breeze Assist.
      const helper = isRecord(inlineSettings) ? inlineSettings : {};
      if (typeof helper.enabled !== 'boolean') inlineSettings = { ...helper, enabled: false };
      return carry();
    }

    case 'warranty': {
      // A copy never records HP licence consent (see the header). The block is
      // rebuilt, not edited, so no consent key can reach the write; collection
      // that was on is switched off and reported, in both modes.
      const hpCollectionWasOn = warrantyHpCmslRequested(inlineSettings);
      if (isRecord(inlineSettings) && 'hpCmsl' in inlineSettings) {
        inlineSettings = { ...inlineSettings, hpCmsl: { enabled: false } };
      }
      const decision = carry();
      if (hpCollectionWasOn && 'carry' in decision) decision.carry.notice = 'consent_required';
      return decision;
    }

    case 'security_agents': {
      const armAuthorized = mayArmSecurityAgents(auth, permissions);
      const check = checkSecurityAgentsLinkWrite({ featurePolicyId, inlineSettings, armAuthorized });
      if (!check.ok) {
        if (check.refusal.status === 403) throw refuse(403, check.refusal.body);
        return { drop: 'settings_not_valid' };
      }
      inlineSettings = check.inlineSettings ?? null;
      options.securityAgentsArmAuthorized = armAuthorized;
      // The write generates the software policy from the owner's catalog and
      // refuses when a package is missing; decide that here, not at write time.
      const settings = securityAgentsInlineSettingsSchema.safeParse(inlineSettings);
      if (settings.success) {
        const ownerPolicy = { id: 'copy', name: 'copy', orgId: owner.orgId, partnerId: owner.partnerId };
        const catalog = await readOwnerCatalog(db, ownerPolicy, settings.data);
        const desired = desiredManagedPolicy({ configPolicy: ownerPolicy, settings: settings.data, ...catalog });
        if (desired.missingCatalog.length > 0 || desired.missingBinary.length > 0) return { drop: 'linked_item_unavailable' };
      }
      return carry();
    }

    case 'oem_updates': {
      const armAuthorized = mayArmOemUpdates(auth, permissions);
      const check = checkOemUpdatesLinkWrite({
        featurePolicyId,
        // Compared with the link in effect: the new parent's, for a new link.
        previous: oemUpdatesPreviousForWrite({
          parentPolicyId: ctx.parent?.id ?? null,
          featureLinks: [],
          parentPolicy: ctx.parent ? { featureLinks: ctx.parent.featureLinks } : null,
        }),
        next: inlineSettings,
        armAuthorized,
      });
      if (!check.ok) {
        if (check.refusal.status === 403) throw refuse(403, check.refusal.body);
        return { drop: 'settings_not_valid' };
      }
      inlineSettings = check.inlineSettings ?? null;
      options.oemUpdatesArmAuthorized = armAuthorized;
      return carry();
    }

    case 'patch': {
      // #13202: a carried patch link that turns BitLocker suspension before
      // restarts on, compared with the link in effect (the new parent's, for a
      // new link), needs devices.execute + MFA. A 403 in both modes. The write
      // is told it was authorized only when it turns it on, so the backstop
      // judges every other carry on its own.
      const previous = patchBitLockerPreviousForWrite({
        parentPolicyId: ctx.parent?.id ?? null,
        featureLinks: [],
        parentPolicy: ctx.parent ? { featureLinks: ctx.parent.featureLinks } : null,
      });
      if (patchBitLockerTurnsOn(previous, inlineSettings)) {
        gate(checkPatchBitLockerArmAllowed(auth, permissions));
        options.patchBitLockerArmAuthorized = true;
      }
      return carry();
    }

    case 'pam': {
      // PAM settings decide elevation capture wherever the copy is applied:
      // carrying them is writing the link (pam.manage_policy + MFA). The
      // refusal is about the caller, so it is a 403 in both modes.
      gate(checkPamLinkWriteAllowed(auth, permissions));
      // The write judges the same authority again (configPolicyPamLink.ts).
      options.codeAuthority = codeAuthorityFor(auth, permissions);
      return carry();
    }

    case 'software_policy': {
      // A software policy whose executable allow/deny rules are in force decides
      // elevation requests wherever the copy is applied: carrying the link is
      // writing it (pam.manage_policy + MFA). One that uninstalls or installs
      // software by itself does so there (devices.execute + MFA). A 403 in both modes.
      if (await linkBringsExecutableRules(featurePolicyId)) gate(checkExecutableRulesArmAllowed(auth, permissions));
      const softwareChange = await linkSoftwareChange(featurePolicyId);
      if (softwareChange) gate(checkAutomaticSoftwareChangeAllowed(auth, permissions, softwareChange));
      return carry();
    }

    case 'onedrive_helper': {
      // The Microsoft 365 tenant and the libraries are the source
      // organization's own (one tenant per organization). In another
      // organization they would name a tenant that is not its own.
      if (owner.orgId !== ctx.sourceOrgId && oneDriveNamesTenant(inlineSettings)) {
        return { drop: 'linked_item_unavailable' };
      }
      return carry();
    }

    // Inline settings with no reference to a tenant's own item, or whose only
    // reference is featurePolicyId, validated above.
    case 'maintenance':
    case 'sensitive_data':
    case 'peripheral_control':
    case 'event_log':
    case 'remote_access':
    case 'vulnerability':
    case 'device_lifecycle':
    case 'hardware_monitoring':
    case 'time_sync':
    case 'workload_inventory':
    case 'system_protection':
    case 'containment':
    case 'wake_on_lan':
      return carry();

    default: {
      // Exhaustive: a feature type added later fails to compile here until
      // someone decides how a copy carries it. At run time a type this copy
      // does not know (a retired one) is left behind, never carried unchecked.
      const unclassified: never = featureType;
      void unclassified;
      return { drop: 'settings_not_valid' };
    }
  }
}

/** True when OneDrive Helper settings name a Microsoft 365 tenant or a library. */
function oneDriveNamesTenant(settings: unknown): boolean {
  if (!isRecord(settings)) return false;
  const tenant = typeof settings.tenantAssociationId === 'string' && settings.tenantAssociationId.trim() !== '';
  const libraries = Array.isArray(settings.libraries) && settings.libraries.length > 0;
  return tenant || libraries;
}

/**
 * Script and catalog ids a compliance link's remediations name, as automation
 * actions, so they go through the one reference rule automations use.
 */
function complianceRemediationReferences(settings: unknown): AutomationAction[] {
  const actions: AutomationAction[] = [];
  const items = isRecord(settings) && Array.isArray(settings.items) ? settings.items : [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (typeof item.remediationScriptId === 'string') {
      actions.push({ type: 'run_script', scriptId: item.remediationScriptId });
    }
    const rules = Array.isArray(item.rules) ? item.rules : [];
    for (const rule of rules) {
      const remediation = isRecord(rule) && isRecord(rule.remediation) ? rule.remediation : null;
      if (!remediation) continue;
      if (remediation.type === 'script' && typeof remediation.scriptId === 'string') {
        actions.push({ type: 'run_script', scriptId: remediation.scriptId });
      } else if (remediation.type === 'software_deploy' && typeof remediation.catalogId === 'string') {
        actions.push({ type: 'deploy_software', catalogId: remediation.catalogId } as AutomationAction);
      }
    }
  }
  return actions;
}

/**
 * A link that runs a script or a command needs the copier's own scripts:execute,
 * and one that deploys software the copier's devices:execute and MFA (refused,
 * in both modes: it is about the caller), plus access to each script it names
 * (left behind when not, like any other unusable reference). The write
 * re-checks with the same authority.
 */
async function copierMayAuthorCode(
  ctx: PlanContext,
  featureType: ConfigFeatureType,
  inlineSettings: unknown,
  options: FeatureLinkWriteOptions,
): Promise<boolean> {
  const authority = codeAuthorityFor(ctx.auth, ctx.permissions);
  try {
    await assertConfigPolicyCodeAuthoringAllowed(db, featureType, inlineSettings, authority);
  } catch (err) {
    if (!(err instanceof ConfigPolicyCodeAuthoringError)) throw err;
    if (err.status === 403) throw refuse(403, err.body);
    return false;
  }
  options.codeAuthority = authority;
  return true;
}

/** Whether the new owner may use every script, package and channel these actions name. */
async function ownerMayUseReferences(owner: CopyOwner, actions: readonly AutomationAction[]): Promise<boolean> {
  if (actions.length === 0) return true;
  try {
    // A savepoint, with the catch outside it, so a refusal never poisons the
    // request transaction.
    await db.transaction((tx) => resolveAutomationReferencesForOwner(tx, owner, actions));
    return true;
  } catch (err) {
    if (err instanceof AutomationReferenceAuthorizationError) return false;
    throw err;
  }
}

async function writeCopy(
  auth: AuthContext,
  owner: CopyOwner,
  data: { name: string; description: string | undefined; parentPolicyId: string | null },
  carried: readonly CarriedLink[],
): Promise<string> {
  const userId = auth.user?.id ?? null;
  try {
    return await withDbTransaction(async () => {
      const policy = await createConfigPolicy(owner, {
        name: data.name,
        ...(data.description !== undefined ? { description: data.description } : {}),
        // Always, whatever the source's state: a copy reaches no device until
        // someone applies and activates it.
        status: 'inactive',
        ...(data.parentPolicyId ? { parentPolicyId: data.parentPolicyId } : {}),
      }, userId);
      for (const link of carried) {
        const added = await addFeatureLink(
          policy.id,
          link.featureType,
          link.featurePolicyId,
          link.inlineSettings,
          // No consent actor for warranty: the write must not be able to stamp
          // HP licence consent for anyone. Elsewhere the actor is the copier
          // (security agents record it as the managed policy's author).
          link.featureType === 'warranty' ? null : { userId },
          undefined,
          // A copy reproduces its source: the built-in backup monitors arrive
          // with the source's monitors link, or not at all (#13261).
          link.featureType === 'backup' ? { ...link.options, skipBuiltInBackupMonitors: true } : link.options,
        );
        // A new policy has no links, so a duplicate means the plan is wrong.
        if (!added) throw new Error(`Copy planned the ${link.featureType} feature twice`);
      }
      return policy.id;
    });
  } catch (err) {
    // The plan ran these checks a moment ago, so reaching one means the data
    // changed in between. The whole copy is rolled back.
    if (err instanceof InvalidParentPolicyError) throw invalidParent();
    if (err instanceof SecurityAgentsLinkWriteError || err instanceof OemUpdatesLinkWriteError) {
      throw refuse(err.status === 403 ? 403 : 400, err.body as Record<string, unknown>);
    }
    if (err instanceof PamLinkWriteError) throw refuse(403, err.body);
    if (err instanceof PatchBitLockerLinkWriteError) throw refuse(403, err.body);
    if (err instanceof AutomationReferenceAuthorizationError) {
      throw refuse(400, { error: 'Unknown or unauthorized automation reference' });
    }
    if (err instanceof ConfigPolicyCodeAuthoringError) throw refuse(err.status, err.body);
    if (err instanceof BackupDestinationNotInOrgError) throw refuse(400, { error: err.message, code: err.code });
    if (err instanceof WarrantyConsentError) throw refuse(400, { error: err.message, code: err.code });
    // Backstop for the settings check the plan ran (featureLinkSettingsWritable).
    if (
      err instanceof z.ZodError
      || err instanceof DuplicateComplianceItemNameError
      || err instanceof ComplianceItemNameTooLongError
      || err instanceof ComplianceRegistryPathNotCollectedError
    ) {
      throw refuse(400, { error: 'A feature of this policy has settings that no longer pass today\'s checks.', code: 'COPY_SETTINGS_NOT_VALID' });
    }
    throw err;
  }
}
