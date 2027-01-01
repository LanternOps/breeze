import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { SOFTWARE_RULE_LISTS, oppositeListRuleSchema, softwarePolicyRuleSchema, type SoftwarePolicyRuleMode } from '@breeze/shared';
import { db, runOnDbTransaction } from '../db';
import {
  devices,
  softwareComplianceStatus,
  softwarePolicies,
  type SoftwarePolicyRulesDefinition,
  type SoftwareRemediationTitle,
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { managedSoftwarePolicyRefusal } from '../services/securityAgents/managedSoftwarePolicyGuard';
import { managedSoftwareOnDevices, nothingManaged } from '../services/softwareManagedTitles';
import { writeRouteAudit } from '../services/auditEvents';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import { scheduleSoftwareRemediation } from '../jobs/softwareRemediationWorker';
import {
  cleanupSoftwarePolicyElevations,
  markPolicyOutOfForce,
  normalizeSoftwarePolicyRules,
  recordSoftwarePolicyAudit,
  SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS,
} from '../services/softwarePolicyService';
import { computeInstallPreviewEligibleDeviceCount } from '../services/softwarePolicyInstallPreview';
import { softwarePolicyAccessCondition } from '../services/softwarePolicyAccess';
import { getSoftwarePolicyCoverage } from '../services/softwarePolicyCoverage';
import {
  MAX_REMEDIATION_DEVICES,
  MAX_REMEDIATION_TITLES,
  MAX_REMEDIATION_TITLES_PER_DEVICE,
  confirmedRemediationTitles,
  implicitRemediationConditions,
  queryRemediationPreview,
  remediationCoveredDeviceIds,
  remediationTitleKey,
  readRemovableDevices,
  remediationTitlesByDevice,
} from '../services/softwarePolicyRemediationPreview';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { assertMayArmInstall, assertMayArmRemoval, protectedAutoRemoveRefusal } from '../services/softwarePolicyAuthorization';
import { carriedRuleListsRefusal, disarmsRemoval, emptyAllowlistRefusal, SOFTWARE_POLICY_CHANGED_CODE, SOFTWARE_POLICY_CHANGED_MESSAGE } from '../services/softwarePolicyRemovalArming';
import { saveListAnswersNotReady, saveListAnswersNotReadyUnderLock } from '../services/softwareListAnswersReady';
import { givenRuleLists, readRuleList, ruleListChanges, ruleListSaveRefusal, rulesToStore } from '../services/softwarePolicyRuleLists';
import { assertMayManageExecutableRules } from '../services/softwarePolicyExecutableRulesAuthorization';
import { lockComplianceRows, lockComplianceRowsOfPolicy } from '../services/softwareComplianceRowLock';
import { cancelDisarmedPolicyUninstalls, type PolicySaveCancelReason } from '../services/softwarePolicyUninstallCancel';
import { captureException } from '../services/sentry';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';

export const softwarePoliciesRoutes = new Hono();
const requireSoftwarePolicyRead = requirePermission(
  PERMISSIONS.DEVICES_READ.resource,
  PERMISSIONS.DEVICES_READ.action,
);
const requireSoftwarePolicyWrite = requirePermission(
  PERMISSIONS.DEVICES_WRITE.resource,
  PERMISSIONS.DEVICES_WRITE.action,
);
const requireSoftwarePolicyExecute = requirePermission(
  PERMISSIONS.DEVICES_EXECUTE.resource,
  PERMISSIONS.DEVICES_EXECUTE.action,
);

softwarePoliciesRoutes.use('*', authMiddleware);
softwarePoliciesRoutes.use('*', requireScope('organization', 'partner', 'system'));

const policyIdParamSchema = z.object({
  id: z.string().guid(),
});

// PAM executable rule (parallel to softwarePolicyRuleSchema, consumed by the
// PAM bridge — not the inventory matcher). sha256 regex is case-insensitive
// for input; the DB CHECK constraint stores lowercase hex.
export const executableRuleSchema = z.object({
  name: z.string().min(1).max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  signer: z.string().max(255).optional(),
  publisher: z.string().max(255).optional(),
  pathGlob: z.string().max(500).optional(),
});

const softwareRulesObjectSchema = z.object({
  software: z.array(softwarePolicyRuleSchema).optional(),
  // The opposite answers: `approved` on a blocklist, `denied` on an allowlist.
  // A save adds an entry only when every running server knows the two lists
  // (softwareListAnswersReady.ts); it keeps them and takes entries out always.
  approved: z.array(oppositeListRuleSchema).optional(),
  denied: z.array(oppositeListRuleSchema).optional(),
  executable: z.array(executableRuleSchema).optional(),
  allowUnknown: z.boolean().optional(),
});

// The rules of an update. A list left out keeps its stored value, so whether
// the policy still carries a rule is judged in the handler, on the result.
// Unknown keys are stripped, so rules that name none of the keys are refused
// here rather than saved as no change.
const updateSoftwareRulesSchema = softwareRulesObjectSchema.refine(
  (r) => SOFTWARE_RULE_LISTS.some((list) => r[list] !== undefined) || r.executable !== undefined || r.allowUnknown !== undefined,
  { message: 'rules must include software, approved, denied, executable or allowUnknown' }
);

/** At least one rule in any list. */
function hasAnyRule(rules: { software?: unknown[]; approved?: unknown[]; denied?: unknown[]; executable?: unknown[] }): boolean {
  return [rules.software, rules.approved, rules.denied, rules.executable].some((list) => (list?.length ?? 0) > 0);
}

// Both software[] and executable[] are optional, but the policy must carry
// at least one rule in at least one of them. A PAM-only policy
// (executable[] populated, software[] empty/absent) is valid; an inventory-
// only policy (software[] populated, executable[] absent) is valid. So is one
// that holds only approved[] or only denied[].
export const softwareRulesSchema = softwareRulesObjectSchema.refine(
  hasAnyRule,
  { message: 'rules must include at least one software[], approved[], denied[] or executable[] entry' }
);

// NOTE: a non-strict z.object STRIPS unknown keys silently rather than
// rejecting them, so a field is invisible to the API until it is declared
// here. Both createPolicySchema and updatePolicySchema reference this one
// object, so a field added here covers the create and update surfaces alike.
export const remediationOptionsSchema = z.object({
  autoUninstall: z.boolean().optional(),
  autoInstall: z.boolean().optional(), // #5505 — see SoftwarePolicyRemediationOptions
  notifyUser: z.boolean().optional(),
  gracePeriod: z.number().int().min(0).max(24 * 90).optional(), // hours; max 90 days
  cooldownMinutes: z.number().int().min(1).max(24 * 90 * 60).optional(),
  maintenanceWindowOnly: z.boolean().optional(),
});

const listPoliciesQuerySchema = z.object({
  mode: z.enum(['allowlist', 'blocklist', 'audit']).optional(),
  isActive: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

// #6960: only the security_agents generator sets managed_by_link_id. Named in
// both write schemas so a client that sends it gets a 400 instead of a silent
// strip that would look like it took effect.
const managedByLinkIdNotSettable = z
  .never({ error: 'managedByLinkId is set only by a configuration policy and cannot be written here' })
  .optional();

const createPolicySchema = z.object({
  orgId: z.string().guid().optional(),
  // Ownership axis (#2126, mirroring config policies #1724). 'organization'
  // (default) = classic org-scoped policy. 'partner' = partner-wide / all-orgs
  // template; the server derives the partner from the caller's own token —
  // a client-supplied partner id is NEVER trusted. orgId is ignored when
  // ownerScope is 'partner'.
  ownerScope: z.enum(['organization', 'partner']).optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(4000).optional(),
  mode: z.enum(['allowlist', 'blocklist', 'audit']),
  rules: softwareRulesSchema,
  enforceMode: z.boolean().optional(),
  remediationOptions: remediationOptionsSchema.optional(),
  managedByLinkId: managedByLinkIdNotSettable,
});

const updatePolicySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
  mode: z.enum(['allowlist', 'blocklist', 'audit']).optional(),
  rules: updateSoftwareRulesSchema.optional(),
  isActive: z.boolean().optional(),
  enforceMode: z.boolean().optional(),
  remediationOptions: remediationOptionsSchema.optional(),
  managedByLinkId: managedByLinkIdNotSettable,
});

const violationsQuerySchema = z.object({
  policyId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const optionalDeviceIdsSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(MAX_REMEDIATION_DEVICES).optional(),
});

// #15436: what a person confirmed, as the preview listed it. The lengths leave
// room for what inventory can hold (its columns count characters, not UTF-16 units).
const remediationTitleSchema = z.object({
  name: z.string().min(1).max(1000),
  vendor: z.string().max(400).nullable(),
  version: z.string().max(200).nullable(),
});
const remediateSchema = optionalDeviceIdsSchema.extend({
  targets: z.array(z.object({
    deviceId: z.string().guid().toLowerCase(),
    titles: z.array(remediationTitleSchema)
      .max(MAX_REMEDIATION_TITLES_PER_DEVICE, `At most ${MAX_REMEDIATION_TITLES_PER_DEVICE} titles per device`),
  })).min(1).max(MAX_REMEDIATION_DEVICES, `At most ${MAX_REMEDIATION_DEVICES} devices per request`).optional(),
}).superRefine(({ deviceIds, targets }, ctx) => {
  if (!targets) return;
  const refuse = (message: string) => ctx.addIssue({ code: 'custom', path: ['targets'], message });
  const named = new Set(targets.map((target) => target.deviceId));
  if (named.size !== targets.length) refuse('targets names a device more than once');
  if (targets.reduce((sum, target) => sum + target.titles.length, 0) > MAX_REMEDIATION_TITLES) {
    refuse(`At most ${MAX_REMEDIATION_TITLES} titles per request`);
  }
  if (deviceIds) {
    const ids = new Set(deviceIds.map((id) => id.toLowerCase()));
    if (ids.size !== named.size || [...ids].some((id) => !named.has(id))) refuse('targets and deviceIds must name the same devices');
  }
});

/**
 * The rules an update stores. A list the request leaves out keeps its stored
 * value unchanged; a supplied one replaces it, and an empty one clears it.
 * `allowUnknown` left out keeps its stored value too, except beside new
 * software rules, where it means off (the editor relies on that).
 */
function mergeRulesUpdate(
  stored: { mode: string; rules: unknown },
  requested: z.infer<typeof updateSoftwareRulesSchema>,
  mode: SoftwarePolicyRuleMode,
): SoftwarePolicyRulesDefinition {
  const current = (stored.rules ?? {}) as Partial<SoftwarePolicyRulesDefinition>;
  const supplied = normalizeSoftwarePolicyRules(requested);
  return rulesToStore(stored, {
    ...givenRuleLists(requested, supplied),
    ...(requested.executable === undefined ? {} : { executable: supplied.executable ?? [] }),
    allowUnknown: requested.allowUnknown ?? (supplied.software.length === 0 && current.allowUnknown === true),
  }, mode) as unknown as SoftwarePolicyRulesDefinition;
}

/**
 * For the audit entry of an update: which rule lists the request supplied, with
 * the number of rules before and after, and a changed `allowUnknown`. Counts
 * only, never the rules.
 */
function ruleChanges(
  stored: unknown,
  requested: z.infer<typeof updateSoftwareRulesSchema> | undefined,
  next: SoftwarePolicyRulesDefinition | undefined,
): {
  ruleLists?: Partial<Record<'software' | 'approved' | 'denied' | 'executable', { before: number; after: number }>>;
  allowUnknown?: { before: boolean; after: boolean };
} {
  const current = (stored ?? {}) as Partial<SoftwarePolicyRulesDefinition>;
  const before = current.allowUnknown === true;
  const after = next?.allowUnknown === true;
  const allowUnknown = next !== undefined && before !== after ? { allowUnknown: { before, after } } : {};
  const ruleLists = {
    ...ruleListChanges(stored, requested, next),
    ...(requested?.executable === undefined
      ? {}
      : { executable: { before: current.executable?.length ?? 0, after: next?.executable?.length ?? 0 } }),
  };
  return Object.keys(ruleLists).length === 0 ? allowUnknown : { ...allowUnknown, ruleLists };
}

export function resolveOrgIdForWrite(
  auth: AuthContext,
  requestedOrgId?: string
): { orgId?: string; error?: string } {
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { error: 'Organization context required' };
    }
    if (requestedOrgId && requestedOrgId !== auth.orgId) {
      return { error: 'Cannot write outside your organization' };
    }
    return { orgId: auth.orgId };
  }

  if (requestedOrgId) {
    if (!auth.canAccessOrg(requestedOrgId)) {
      return { error: 'Access denied to this organization' };
    }
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) {
    return { orgId: auth.orgId };
  }

  if (Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.length === 1) {
    return { orgId: auth.accessibleOrgIds[0] };
  }

  return { error: 'orgId is required for this scope' };
}

async function getPolicyWithAccess(policyId: string, auth: AuthContext, options?: { forUpdate?: boolean; forReference?: boolean }) {
  const conditions: SQL[] = [eq(softwarePolicies.id, policyId)];
  const accessCondition = softwarePolicyAccessCondition(auth);
  if (accessCondition) conditions.push(accessCondition);

  const query = db
    .select()
    .from(softwarePolicies)
    .where(and(...conditions))
    .limit(1);
  // Saves wait for each other. A worker's audit, which refers to the policy, does
  // not wait for them: it may hold the status row that the save needs next (#15435).
  // `forReference`: for a caller that locks status rows and refers to the policy later (settlePolicyForce).
  const [policy] = options?.forUpdate ? await query.for('no key update')
    : options?.forReference ? await query.for('key share') : await query;

  return policy ?? null;
}

/**
 * The audit a save's cancel of queued automatic uninstalls writes (#14736):
 * the entry Clear and Approve write, with the count, tied to the save.
 */
function auditDisarmCancel(
  c: Parameters<typeof writeRouteAudit>[0],
  auth: AuthContext,
  policy: { id: string; name: string; orgId: string | null; partnerId: string | null },
  reason: PolicySaveCancelReason,
  outcome: { names: string[]; cancelled: number },
): void {
  if (outcome.cancelled === 0) return;
  const details = { softwareNames: outcome.names, cancelled: outcome.cancelled, reason };
  const action = SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS.uninstallsCancelled;
  recordSoftwarePolicyAudit({
    orgId: policy.orgId,
    partnerId: policy.partnerId,
    policyId: policy.id,
    action,
    actor: 'user',
    actorId: auth.user.id,
    details,
  }).catch((err) => {
    console.error(`[softwarePolicies] Audit write failed for ${action}:`, err);
  });
  writeRouteAudit(c, {
    orgId: policy.orgId,
    action: `software_policy.${action}`,
    resourceType: 'software_policy',
    resourceId: policy.id,
    resourceName: policy.name,
    details,
  });
}

// Resolve the device IDs a site-restricted caller may act on within their org,
// narrowed by `permissions.allowedSiteIds`. Returns null when the caller has no
// site restriction (no narrowing needed). Site is an app-layer-only authz axis
// — Postgres RLS does NOT defend it — so a site-restricted org user must not
// remediate devices in sites outside their allowlist. Mirrors
// `resolveSiteAllowedDeviceIds` in sentinelOne.ts.
async function resolveSiteAllowedDeviceIds(
  orgId: string,
  perms: UserPermissions | undefined,
): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db
    .select({ id: devices.id, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.orgId, orgId));
  return orgDevices
    .filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId))
    .map((d) => d.id);
}

softwarePoliciesRoutes.get(
  '/',
  requireSoftwarePolicyRead,
  zValidator('query', listPoliciesQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const conditions: SQL[] = [];
    const accessCondition = softwarePolicyAccessCondition(auth);
    if (accessCondition) conditions.push(accessCondition);
    if (query.mode) conditions.push(eq(softwarePolicies.mode, query.mode));
    conditions.push(eq(softwarePolicies.isActive, query.isActive === undefined ? true : query.isActive === 'true'));

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;

    const [countRow] = await db
      .select({ count: sql<number>`count(*)` })
      .from(softwarePolicies)
      .where(where);

    const rows = await db
      .select()
      .from(softwarePolicies)
      .where(where)
      .orderBy(desc(softwarePolicies.updatedAt), desc(softwarePolicies.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: rows,
      pagination: {
        total: Number(countRow?.count ?? 0),
        limit,
        offset,
      },
    });
  }
);

softwarePoliciesRoutes.post(
  '/',
  requireSoftwarePolicyWrite,
  requireMfa(),
  zValidator('json', createPolicySchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const payload = c.req.valid('json');

    // #5505 D3: arming remediationOptions.autoInstall installs software on
    // managed devices, so it needs deployment-grade authorization
    // (devices.execute + MFA) on top of the devices:write + requireMfa() this
    // route already carries. `stored` is null — nothing exists yet — so the
    // merged state is the body alone.
    const armDenied = await assertMayArmInstall(c, null, {
      mode: payload.mode,
      enforceMode: payload.enforceMode,
      remediationOptions: payload.remediationOptions,
    });
    if (armDenied) return armDenied;

    // Ownership axis (#2126). Partner-wide templates push rules to devices in
    // ALL orgs under the partner (including orgs created later), so creation is
    // gated on the partner-wide capability — same gate as configuration
    // policies. The partner is ALWAYS derived from the caller's own token.
    let owner: { orgId: string | null; partnerId: string | null };
    if (payload.ownerScope === 'partner') {
      if (!auth.partnerId) {
        return c.json({ error: 'Partner-wide software policies require partner scope' }, 403);
      }
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: 'Partner-wide software policies require full partner org access (orgAccess must be "all")' }, 403);
      }
      owner = { orgId: null, partnerId: auth.partnerId };
    } else {
      // The frontend always sends ?orgId=<currentOrgId> on partner-scope POSTs,
      // not in the JSON body. Reading only from payload.orgId left partner-scope
      // users with no resolvable org (#808: "orgId is required for this scope"
      // after the underlying 500 from #807 was fixed).
      const resolvedOrg = resolveOrgIdForWrite(
        auth,
        payload.orgId ?? c.req.query('orgId') ?? undefined
      );
      if (!resolvedOrg.orgId) {
        return c.json({ error: resolvedOrg.error ?? 'Organization resolution failed' }, 400);
      }
      owner = { orgId: resolvedOrg.orgId, partnerId: null };
    }

    const rules = rulesToStore(null, normalizeSoftwarePolicyRules(payload.rules), payload.mode) as unknown as SoftwarePolicyRulesDefinition;
    if (!hasAnyRule(rules)) {
      return c.json({ error: 'At least one software or executable rule is required' }, 400);
    }

    const listRefusal = ruleListSaveRefusal(null, rules, payload.mode, await saveListAnswersNotReady(rules));
    if (listRefusal) return c.json(listRefusal.body, listRefusal.status);

    // #8959: the Breeze agent and Breeze Assist are never removed.
    const protectedRefusal = protectedAutoRemoveRefusal(rules);
    if (protectedRefusal) return c.json(protectedRefusal, 400);

    const removalState = {
      mode: payload.mode,
      enforceMode: payload.enforceMode ?? false,
      isActive: true,
      rules,
      remediationOptions: payload.remediationOptions,
    };
    const emptyRefusal = emptyAllowlistRefusal(null, removalState);
    if (emptyRefusal) return c.json(emptyRefusal, 400);

    // #8959: a policy that uninstalls software by itself (autoRemove on a
    // denying rule, or autoUninstall on either list) needs devices.execute + MFA.
    const armRemoveDenied = await assertMayArmRemoval(c, null, removalState);
    if (armRemoveDenied) return armRemoveDenied;

    // PAM authority (#5480): setting rules.executable[] on an
    // allowlist/blocklist policy feeds the PAM auto-approve/auto-deny bridge,
    // so it needs pam.manage_policy on top of the devices:write this route
    // already carries.
    const execRulesDenied = await assertMayManageExecutableRules(c, null, {
      mode: payload.mode,
      executable: rules.executable,
    });
    if (execRulesDenied) return execRulesDenied;

    const notReady = await saveListAnswersNotReadyUnderLock(null, rules);
    if (notReady) return c.json(notReady.body, notReady.status);

    const [policy] = await db
      .insert(softwarePolicies)
      .values({
        orgId: owner.orgId,
        partnerId: owner.partnerId,
        name: payload.name,
        description: payload.description ?? null,
        mode: payload.mode,
        rules,
        enforceMode: payload.enforceMode ?? false,
        remediationOptions: payload.remediationOptions ?? null,
        createdBy: auth.user.id,
      })
      .returning();
    if (!policy) {
      return c.json({ error: 'Failed to create policy' }, 500);
    }

    let scheduleWarning: string | undefined;
    try {
      await scheduleSoftwareComplianceCheck(policy.id);
    } catch (error) {
      scheduleWarning = error instanceof Error ? error.message : 'Failed to schedule compliance check';
      console.error(`[softwarePolicies] Failed to schedule compliance check for policy ${policy.id}:`, error);
      captureException(error);
    }

    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'policy_created',
      actor: 'user',
      actorId: auth.user.id,
      details: {
        mode: policy.mode,
      },
    }).catch((err) => {
      console.error('[softwarePolicies] Audit write failed for policy_created:', err);
    });

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'software_policy.create',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: {
        mode: policy.mode,
        enforceMode: policy.enforceMode,
        rules: rules.software.length + (rules.approved?.length ?? 0) + (rules.denied?.length ?? 0) + (rules.executable?.length ?? 0),
        scheduleWarning,
      },
    });

    return c.json({ data: policy, warning: scheduleWarning }, 201);
  }
);

softwarePoliciesRoutes.get('/compliance/overview', requireSoftwarePolicyRead, async (c) => {
  const auth = c.get('auth');
  const perms = c.get('permissions') as UserPermissions | undefined;

  const conditions: SQL[] = [];
  const orgCondition = auth.orgCondition(devices.orgId);
  if (orgCondition) conditions.push(orgCondition);
  if (perms?.allowedSiteIds && auth.orgId) {
    if (perms.allowedSiteIds.length === 0) {
      return c.json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    }
    conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
  }

  const worstStatusSq = db
    .select({
      deviceId: softwareComplianceStatus.deviceId,
      worstStatus: sql<string>`
        CASE
          WHEN MAX(CASE WHEN ${softwareComplianceStatus.status} = 'violation' THEN 1 ELSE 0 END) = 1 THEN 'violation'
          WHEN MAX(CASE WHEN ${softwareComplianceStatus.status} = 'unknown' THEN 1 ELSE 0 END) = 1 THEN 'unknown'
          ELSE 'compliant'
        END
      `.as('worst_status'),
    })
    .from(softwareComplianceStatus)
    .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .groupBy(softwareComplianceStatus.deviceId)
    .as('device_worst');

  const counts = await db
    .select({
      status: worstStatusSq.worstStatus,
      count: sql<number>`count(*)::int`,
    })
    .from(worstStatusSq)
    .groupBy(worstStatusSq.worstStatus);

  let compliant = 0;
  let violations = 0;
  let unknown = 0;
  let total = 0;
  for (const row of counts) {
    total += row.count;
    if (row.status === 'compliant') compliant = row.count;
    else if (row.status === 'violation') violations = row.count;
    else unknown += row.count;
  }

  return c.json({ total, compliant, violations, unknown });
});

softwarePoliciesRoutes.get(
  '/violations',
  requireSoftwarePolicyRead,
  zValidator('query', violationsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const conditions: SQL[] = [eq(softwareComplianceStatus.status, 'violation')];
    const orgCondition = auth.orgCondition(devices.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (perms?.allowedSiteIds && auth.orgId) {
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      if (query.deviceId && !allowedDeviceIds!.includes(query.deviceId)) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ data: [], total: 0 });
      }
      conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }
    if (query.policyId) conditions.push(eq(softwareComplianceStatus.policyId, query.policyId));
    if (query.deviceId) conditions.push(eq(softwareComplianceStatus.deviceId, query.deviceId));

    const rows = await db
      .select({
        device: {
          id: devices.id,
          hostname: devices.hostname,
          displayName: devices.displayName,
          status: devices.status,
          osType: devices.osType,
        },
        compliance: {
          id: softwareComplianceStatus.id,
          policyId: softwareComplianceStatus.policyId,
          status: softwareComplianceStatus.status,
          violations: softwareComplianceStatus.violations,
          lastChecked: softwareComplianceStatus.lastChecked,
          remediationStatus: softwareComplianceStatus.remediationStatus,
          // #14794: the newest stored reason (the agent's redacted message),
          // shown beside a failed or given-up automatic uninstall. Only the
          // last message, not the error history.
          lastRemediationError: sql<string | null>`${softwareComplianceStatus.remediationErrors} -> -1 ->> 'message'`,
          installRemediationStatus: softwareComplianceStatus.installRemediationStatus,
          lastInstallRemediationAttempt: softwareComplianceStatus.lastInstallRemediationAttempt,
          installRemediationAttempts: softwareComplianceStatus.installRemediationAttempts,
        },
      })
      .from(softwareComplianceStatus)
      .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
      .where(and(...conditions))
      .orderBy(desc(softwareComplianceStatus.lastChecked))
      .limit(query.limit ?? 100);

    return c.json({ data: rows, total: rows.length });
  }
);

softwarePoliciesRoutes.get(
  '/:id',
  requireSoftwarePolicyRead,
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    return c.json({ data: policy });
  }
);

// #5505 W06 — the pre-arm dry run behind PolicyForm's "this will install
// missing software on ~N device(s)" warning (spec Risks §2, "Fleet-wide first
// run"). Read-only: same auth gate and site-ceiling narrowing as its GET
// siblings, arms nothing, needs no MFA and no canMutateOrgWideGovernance
// (those gates exist only on writes).
//
// Response contract is exactly `{ eligibleDeviceCount: number }` and must stay
// that way: W04 (#5509) is specified to consume that shape and degrade any
// non-2xx to "unavailable". That UI has NOT landed — as of this wave nothing
// under apps/web references install-preview — so the contract is owed to W04's
// plan, not to shipped code.
//
// Known limitation the bare number cannot express: the count reflects
// violations the compliance worker recorded on its last pass, and policy
// create/update only ENQUEUE a recheck. A never-evaluated policy therefore
// previews as 0. The service logs that case rather than returning a
// distinguishable value; giving the operator an explicit "not measured yet"
// state is W04's call, because it would change this contract.
softwarePoliciesRoutes.get(
  '/:id/install-preview',
  requireSoftwarePolicyRead,
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    // Tenancy is the existing getPolicyWithAccess 404, unchanged: a
    // nonexistent id and a cross-tenant id both match zero rows and produce
    // the byte-identical body, so this route leaks neither case.
    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // `missing` violations — the only kind autoInstall ever acts on — are only
    // ever emitted for allowlist policies (evaluateSoftwareInventory's
    // blocklist/audit branches only ever emit `unauthorized`). Short-circuit
    // before resolving a single device.
    if (policy.mode !== 'allowlist') {
      return c.json({ eligibleDeviceCount: 0 });
    }

    // Site-ceiling gate (app-layer only — Postgres RLS does not defend it),
    // mirroring GET /violations, so a site-restricted caller previews the same
    // device set they are actually allowed to act on.
    let siteAllowedDeviceIds: string[] | null = null;
    if (perms?.allowedSiteIds && auth.orgId) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ eligibleDeviceCount: 0 });
      }
      siteAllowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
    }

    const rules = normalizeSoftwarePolicyRules(policy.rules);
    const eligibleDeviceCount = await computeInstallPreviewEligibleDeviceCount({
      policyId: policy.id,
      rules,
      siteAllowedDeviceIds,
    });

    return c.json({ eligibleDeviceCount });
  }
);

// #9635 — which devices this policy actually governs. A device follows ONE
// software policy (closest assignment, then priority, then age), so a policy
// can be assigned yet govern no device; the web shows "applies to 0 devices /
// overridden by X" from this. Read-only, same gates as install-preview.
softwarePoliciesRoutes.get(
  '/:id/coverage',
  requireSoftwarePolicyRead,
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    let opts: { restrictToDeviceIds?: string[] } = {};
    if (perms?.allowedSiteIds && auth.orgId) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ data: { assignedDeviceCount: 0, appliesToDeviceCount: 0, overriddenBy: [] } });
      }
      opts = { restrictToDeviceIds: (await resolveSiteAllowedDeviceIds(auth.orgId, perms)) ?? [] };
    }

    return c.json({ data: await getSoftwarePolicyCoverage(policy.id, opts) });
  }
);

softwarePoliciesRoutes.patch(
  '/:id',
  requireSoftwarePolicyWrite,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  zValidator('json', updatePolicySchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    // Before the lock: whether every running server knows `approved` and `denied`.
    const listsNotReady = await saveListAnswersNotReady(payload.rules);

    // Locked for the rest of the request transaction: every gate below judges
    // the policy as it stands when this update lands, not an earlier version
    // a concurrent edit (e.g. adding executable rules) has since replaced. The
    // rule lists this update keeps come from this same row.
    const policy = await getPolicyWithAccess(id, auth, { forUpdate: true });
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // Partner-wide templates are READABLE by any member of the partner but
    // administrable only with the partner-wide capability — editing rules
    // changes enforcement across every org under the partner.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    // #6960: a generated (security_agents) policy is owned by its config policy.
    const managed = await managedSoftwarePolicyRefusal(policy);
    if (managed) return c.json(managed, 409);

    // #5505 D3: evaluated over the POST-WRITE merged state — the stored row
    // overlaid with this body — so editing an ALREADY-armed policy is gated
    // too. Adding a catalogId to an armed policy installs new software, and
    // that must not be reachable with a weaker credential than arming was.
    const armDenied = await assertMayArmInstall(c, policy, {
      mode: payload.mode,
      enforceMode: payload.enforceMode,
      remediationOptions: payload.remediationOptions,
    });
    if (armDenied) return armDenied;

    // Merged up front (rather than inline below) so every rule check judges
    // the same rules the update will store.
    const nextMode = payload.mode ?? policy.mode;
    let nextRules: SoftwarePolicyRulesDefinition | undefined;
    if (payload.rules !== undefined) {
      nextRules = mergeRulesUpdate(policy, payload.rules, nextMode);
      if (!hasAnyRule(normalizeSoftwarePolicyRules(nextRules))) {
        return c.json({ error: 'At least one software or executable rule is required' }, 400);
      }
    }

    // #7947: judged only when this update changes the mode or the rules, over
    // the resulting pair (body value, else the stored one). An edit that
    // touches neither (rename, deactivate) is not refused for what is stored.
    if (payload.mode !== undefined || nextRules !== undefined) {
      const carriedRefusal = carriedRuleListsRefusal(policy, payload.mode, payload.rules);
      if (carriedRefusal) return c.json(carriedRefusal, 400);
      const listRefusal = ruleListSaveRefusal(policy, normalizeSoftwarePolicyRules(nextRules ?? policy.rules), nextMode, listsNotReady);
      if (listRefusal) return c.json(listRefusal.body, listRefusal.status);
    }

    // #8959: the Breeze agent and Breeze Assist are never removed. Judged on
    // the rules this update writes, so a stored rule never blocks a rename.
    if (nextRules !== undefined) {
      const protectedRefusal = protectedAutoRemoveRefusal(nextRules);
      if (protectedRefusal) return c.json(protectedRefusal, 400);
    }

    const removalPatch = {
      mode: payload.mode,
      enforceMode: payload.enforceMode,
      isActive: payload.isActive,
      rules: nextRules,
      remediationOptions: payload.remediationOptions,
    };
    const emptyRefusal = emptyAllowlistRefusal(policy, removalPatch);
    if (emptyRefusal) return c.json(emptyRefusal, 400);

    // #8959: an update that makes the policy uninstall more by itself than the
    // stored one (willBeArmedForRemoval lists the changes, for both lists)
    // needs devices.execute + MFA; one that leaves it as it was does not.
    const armRemoveDenied = await assertMayArmRemoval(c, policy, removalPatch);
    if (armRemoveDenied) return armRemoveDenied;

    // PAM authority (#5480): setting/changing rules.executable[], switching
    // mode on a policy that carries executable[], or setting such a policy
    // active again (an inactive or deleted one) feeds the PAM
    // auto-approve/auto-deny bridge — needs pam.manage_policy on top of the
    // devices:write this route already carries. A supplied list is judged as
    // it will be stored; one left out stays as it is.
    const storedRules = policy.rules as { executable?: unknown[] } | null | undefined;
    const nextExecutable = payload.rules?.executable === undefined ? undefined : (nextRules?.executable ?? []);
    const execRulesDenied = await assertMayManageExecutableRules(
      c,
      { mode: policy.mode, executable: storedRules?.executable, isActive: policy.isActive },
      { mode: payload.mode, executable: nextExecutable, isActive: payload.isActive }
    );
    if (execRulesDenied) return execRulesDenied;

    const updates: Omit<Partial<typeof softwarePolicies.$inferInsert>, 'approvalGeneration'> & { approvalGeneration?: SQL } = {
      updatedAt: new Date(),
      // Site-ceiling gate contract §3: bump on every PATCH so a queued
      // compliance/remediation job carrying the OLD generation can tell it
      // has been superseded and skip acting on stale config.
      approvalGeneration: sql`${softwarePolicies.approvalGeneration} + 1`,
    };

    if (payload.name !== undefined) updates.name = payload.name;
    if (payload.description !== undefined) updates.description = payload.description;
    if (payload.mode !== undefined) updates.mode = payload.mode;
    if (payload.isActive !== undefined) updates.isActive = payload.isActive;
    if (payload.enforceMode !== undefined) updates.enforceMode = payload.enforceMode;
    if (payload.remediationOptions !== undefined) updates.remediationOptions = payload.remediationOptions;

    if (nextRules !== undefined) {
      updates.rules = nextRules;
    } else if (nextMode !== policy.mode && readRuleList(policy.rules, 'software').length > 0) {
      // The kept rules mean something else now: `since` starts again on a
      // blocklist and goes under any other mode.
      updates.rules = mergeRulesUpdate(policy, {}, nextMode);
    }

    const notReady = nextRules === undefined ? null : await saveListAnswersNotReadyUnderLock(policy.rules, nextRules);
    if (notReady) return c.json(notReady.body, notReady.status);

    let updated: typeof policy | undefined;
    let disarmCancel = { names: [] as string[], cancelled: 0 };
    try {
      updated = await db.transaction(async (tx) => {
        // Compare-and-set on the generation of the row every gate above judged
        // (#8959 W4a). The row lock taken at the read already serializes
        // concurrent edits; this keeps the write conditional on that same row
        // even if the read ever loses its lock.
        const [next] = await tx
          .update(softwarePolicies)
          .set(updates)
          .where(and(
            eq(softwarePolicies.id, policy.id),
            eq(softwarePolicies.approvalGeneration, policy.approvalGeneration),
          ))
          .returning();
        if (!next) return undefined;
        if (policy.isActive && payload.isActive === false) {
          await cleanupSoftwarePolicyElevations(tx, policy.id);
        }
        // #14736: the titles this save stopped removing lose their queued
        // automatic uninstalls, in the same transaction as the write.
        // Disarming needs no devices.execute: cancelling is the safe direction.
        if (disarmsRemoval(policy, next)) {
          disarmCancel = await runOnDbTransaction(tx, () => cancelDisarmedPolicyUninstalls({
            policy, before: policy, after: next, reason: 'policy_update',
          }));
        }
        // #15435: off, it is in force nowhere. Switched on again, each title waits
        // from then. After the cancel, which locks its commands first.
        if (payload.isActive !== undefined && payload.isActive !== policy.isActive) await markPolicyOutOfForce(tx, policy.id);
        return next;
      });
    } catch (error) {
      console.error(`[softwarePolicies] Failed to update policy ${id}:`, error);
      captureException(error);
      return c.json({ error: 'Failed to update policy' }, 500);
    }
    if (!updated) {
      return c.json({ error: SOFTWARE_POLICY_CHANGED_MESSAGE, code: SOFTWARE_POLICY_CHANGED_CODE }, 409);
    }

    let scheduleWarning: string | undefined;
    try {
      await scheduleSoftwareComplianceCheck(policy.id, undefined, updated?.approvalGeneration);
    } catch (error) {
      scheduleWarning = error instanceof Error ? error.message : 'Failed to schedule compliance check';
      console.error(`[softwarePolicies] Failed to schedule compliance check for policy ${policy.id}:`, error);
      captureException(error);
    }

    const auditDetails = {
      // A change of mode alone also writes the rules (see above).
      updatedFields: Array.from(new Set([...Object.keys(payload), ...(updates.rules === undefined ? [] : ['rules'])])),
      ...ruleChanges(policy.rules, payload.rules, nextRules),
      scheduleWarning,
    };
    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'policy_updated',
      actor: 'user',
      actorId: auth.user.id,
      details: auditDetails,
    }).catch((err) => {
      console.error('[softwarePolicies] Audit write failed for policy_updated:', err);
    });

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'software_policy.update',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: updated?.name ?? policy.name,
      details: auditDetails,
    });
    auditDisarmCancel(c, auth, updated, 'policy_update', disarmCancel);

    return c.json({ data: updated ?? policy, warning: scheduleWarning });
  }
);

softwarePoliciesRoutes.delete(
  '/:id',
  requireSoftwarePolicyWrite,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');

    // Locked: the uninstalls cancelled below are judged on this row.
    const policy = await getPolicyWithAccess(id, auth, { forUpdate: true });
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // Same partner-wide administration gate as PATCH: deleting a partner-wide
    // template strips enforcement from every org under the partner.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    // #6960: removed by deleting or editing its config policy, never directly.
    const managed = await managedSoftwarePolicyRefusal(policy);
    if (managed) return c.json(managed, 409);

    let disarmCancel = { names: [] as string[], cancelled: 0 };
    try {
      await db.transaction(async (tx) => {
        await tx
          .update(softwarePolicies)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(softwarePolicies.id, id));
        await cleanupSoftwarePolicyElevations(tx, id);
        // #14736: a deleted list removes nothing, so its queued automatic
        // uninstalls are cancelled with the delete.
        const deleted = { ...policy, isActive: false };
        if (disarmsRemoval(policy, deleted)) {
          disarmCancel = await runOnDbTransaction(tx, () => cancelDisarmedPolicyUninstalls({
            policy, before: policy, after: deleted, reason: 'policy_delete',
          }));
        }
        await lockComplianceRowsOfPolicy(id, tx);
        await tx
          .delete(softwareComplianceStatus)
          .where(eq(softwareComplianceStatus.policyId, id));
      });
    } catch (error) {
      console.error(`[softwarePolicies] Failed to delete policy ${id}:`, error);
      captureException(error);
      return c.json({ error: 'Failed to delete policy' }, 500);
    }

    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'policy_deleted',
      actor: 'user',
      actorId: auth.user.id,
      details: { name: policy.name },
    }).catch((err) => {
      console.error('[softwarePolicies] Audit write failed for policy_deleted:', err);
    });

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'software_policy.delete',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
    });
    auditDisarmCancel(c, auth, policy, 'policy_delete', disarmCancel);

    return c.json({ success: true, id: policy.id });
  }
);

softwarePoliciesRoutes.post(
  '/:id/check',
  requireSoftwarePolicyExecute,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // A partner-owned policy can evaluate (and auto-remediate) devices across
    // every organization under the partner. Restricted partner users must not
    // be able to trigger that system-scoped work.
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    let rawPayload: unknown;
    try {
      rawPayload = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON in request body' }, 400);
    }
    const parsed = optionalDeviceIdsSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues.map((issue) => issue.message).join('; ') }, 400);
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    const siteAllowedDeviceIds = await resolveRemediationSiteAllowlist(policy, perms);

    let targetDeviceIds = parsed.data.deviceIds
      ? Array.from(new Set(parsed.data.deviceIds))
      : undefined;

    if (targetDeviceIds) {
      if (siteAllowedDeviceIds) {
        const allowed = new Set(siteAllowedDeviceIds);
        if (targetDeviceIds.some((deviceId) => !allowed.has(deviceId))) {
          return c.json({ error: 'Access to one or more device sites denied' }, 403);
        }
      }

      const deviceConditions: SQL[] = [inArray(devices.id, targetDeviceIds)];
      const orgCondition = auth.orgCondition(devices.orgId);
      if (orgCondition) deviceConditions.push(orgCondition);
      if (policy.orgId) deviceConditions.push(eq(devices.orgId, policy.orgId));

      const authorizedDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(...deviceConditions));
      const authorizedIds = new Set(authorizedDevices.map((device) => device.id));
      if (targetDeviceIds.some((deviceId) => !authorizedIds.has(deviceId))) {
        return c.json({ error: 'Access to one or more devices denied' }, 403);
      }
    } else if (siteAllowedDeviceIds) {
      if (siteAllowedDeviceIds.length === 0) {
        return c.json({ message: 'No accessible devices found for compliance check', queued: 0 });
      }
      targetDeviceIds = siteAllowedDeviceIds;
    }

    let jobId: string;
    try {
      jobId = await scheduleSoftwareComplianceCheck(policy.id, targetDeviceIds, undefined, { waitForQueue: true });
    } catch (error) {
      console.error(`[softwarePolicies] Failed to schedule on-demand compliance check for policy ${id}:`, error);
      captureException(error);
      return c.json({ error: 'Failed to schedule compliance check. Please try again.' }, 503);
    }

    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'compliance_check_requested',
      actor: 'user',
      actorId: auth.user.id,
      details: { jobId, deviceIds: targetDeviceIds ?? null },
    }).catch((err) => {
      console.error('[softwarePolicies] Audit write failed for compliance_check_requested:', err);
    });

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'software_policy.check',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: { jobId, deviceCount: targetDeviceIds?.length ?? 0 },
    });

    return c.json({ message: 'Compliance check scheduled', jobId });
  }
);

// The site allowlist for a remediation/preview caller. `allowedSiteIds` is only
// ever set for org-scope users, so `policy.orgId` is the relevant org. A
// partner-wide policy (orgId NULL, #2126) is RLS-invisible to org-scope
// callers, so a site-restricted caller can't normally get here — if one
// somehow does, fail closed (empty allowlist = no devices).
async function resolveRemediationSiteAllowlist(
  policy: { orgId: string | null },
  perms: UserPermissions | undefined,
): Promise<string[] | null> {
  return policy.orgId
    ? resolveSiteAllowedDeviceIds(policy.orgId, perms)
    : (perms?.allowedSiteIds ? [] : null);
}

// #3616 — the dry run behind the Remediate confirmation dialog (incident
// #3381: 259 devices lost software to one click with no count shown). It
// resolves the same server-side target set the remediate route would, narrowed
// to devices that hold at least one `unauthorized` violation (the only kind the
// uninstall worker acts on), and returns the exact `deviceIds` the dialog must
// send back on confirm — so what runs is what was shown, and the set cannot
// widen between preview and confirm. `targets` lists the titles of each device,
// and the confirm sends them back (#15436). Read-only, like /:id/install-preview:
// arms and queues nothing, so it takes the read gate and no MFA (the confirm
// POST keeps both the execute permission and MFA).
softwarePoliciesRoutes.get(
  '/:id/remediate/preview',
  requireSoftwarePolicyRead,
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }
    if (policy.mode === 'audit') {
      return c.json({ error: 'Remediation is not available for audit-only policies' }, 400);
    }

    const siteAllowedDeviceIds = await resolveRemediationSiteAllowlist(policy, perms);
    const preview = await queryRemediationPreview({
      policyId: policy.id,
      orgCondition: auth.orgCondition(devices.orgId),
      siteAllowedDeviceIds,
    });

    return c.json({
      policy: { id: policy.id, name: policy.name, mode: policy.mode },
      ...preview,
    });
  }
);

softwarePoliciesRoutes.post(
  '/:id/remediate',
  requireSoftwarePolicyExecute,
  requireMfa(),
  zValidator('param', policyIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const policy = await getPolicyWithAccess(id, auth);
    if (!policy) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // #6960: manual remediation authorizes uninstall independently of the
    // policy's own autoUninstall, which a generated policy never sets.
    const managed = await managedSoftwarePolicyRefusal(policy);
    if (managed) return c.json(managed, 409);

    if (policy.mode === 'audit') {
      return c.json({ error: 'Remediation is not available for audit-only policies' }, 400);
    }

    let rawPayload: unknown;
    try {
      rawPayload = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON in request body' }, 400);
    }
    const parsed = remediateSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues.map((issue) => issue.message).join('; ') }, 400);
    }

    const { targets } = parsed.data;
    let targetDeviceIds = targets?.map((target) => target.deviceId) ?? parsed.data.deviceIds ?? [];
    /** Named devices in the caller's scope that the policy does not cover when this runs. */
    let notCovered = 0;

    // Site is an app-layer-only authz axis (RLS does not defend it). A
    // site-restricted org user must not remediate devices in sites outside
    // their allowlist — whether named explicitly via body.deviceIds or
    // selected implicitly from the policy's violations. `allowedSiteIds` is
    // only ever set for org-scope users, so `policy.orgId` is the relevant org.
    // A partner-wide policy (orgId NULL, #2126) is RLS-invisible to org-scope
    // callers, so a site-restricted caller can't normally reach this branch —
    // if one somehow does, fail closed (empty allowlist = no devices).
    const perms = c.get('permissions') as UserPermissions | undefined;
    const siteAllowedDeviceIds = await resolveRemediationSiteAllowlist(policy, perms);

    if (targetDeviceIds.length > 0) {
      // Deny the whole batch (matching sentinelOne.ts hasDeniedDeviceSite) if
      // any explicitly-named device is out of the caller's site scope.
      if (siteAllowedDeviceIds) {
        const allowed = new Set(siteAllowedDeviceIds);
        if (targetDeviceIds.some((deviceId) => !allowed.has(deviceId))) {
          return c.json({ error: 'Access to one or more device sites denied' }, 403);
        }
      }

      const deviceConditions: SQL[] = [inArray(devices.id, targetDeviceIds)];
      const orgCondition = auth.orgCondition(devices.orgId);
      if (orgCondition) deviceConditions.push(orgCondition);

      const allowedDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(...deviceConditions));
      // A confirmed list is an order as a whole: one device out of reach refuses it.
      if (targets && allowedDevices.length !== targets.length) {
        return c.json({ error: 'Access to one or more devices denied' }, 403);
      }
      // Only devices the policy covers when this runs (the preview selected the same way).
      targetDeviceIds = await remediationCoveredDeviceIds(policy.id, allowedDevices.map((device) => device.id));
      notCovered = allowedDevices.length - targetDeviceIds.length;
    } else {
      // Legacy empty-body path: the server resolves the set on its own. The
      // web UI no longer uses it (#3616) — it previews via GET
      // /:id/remediate/preview and confirms with the exact previewed ids.
      const complianceConditions = implicitRemediationConditions(
        policy.id,
        auth.orgCondition(devices.orgId),
        siteAllowedDeviceIds,
        await remediationCoveredDeviceIds(policy.id),
      );
      if (!complianceConditions) {
        return c.json({ message: 'No matching violating devices found for remediation', queued: 0 });
      }

      targetDeviceIds = (await readRemovableDevices(complianceConditions)).removable.map((row) => row.deviceId);
    }

    if (targetDeviceIds.length === 0) {
      return c.json({ message: 'No matching violating devices found for remediation', queued: 0, notCovered });
    }

    // The policy before its rows (settlePolicyForce), and before the jobs are
    // queued: a wait for it does not come between the queue and the stamp below.
    if (!(await getPolicyWithAccess(id, auth, { forReference: true }))) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // #15436: the order holds titles, not "whatever is found when it runs": the
    // confirmed ones that are findings of the device now, or without `targets`
    // all findings of now but what Breeze manages there (#15438; a confirmed
    // one is left to the job, which says so). A device with none gets no order.
    const found = await remediationTitlesByDevice(policy.id, targetDeviceIds);
    const confirmed = targets && new Map(targets.map((target) => [target.deviceId, target.titles]));
    const managedOn = confirmed ? null : await managedSoftwareOnDevices([...found].map(([deviceId, rows]) => ({ deviceId, rows })));
    const titles = new Map<string, SoftwareRemediationTitle[]>();
    let titleCount = 0;
    let droppedTitles = 0;
    for (const deviceId of targetDeviceIds) {
      const isManaged = managedOn?.get(deviceId) ?? nothingManaged;
      const findings = (found.get(deviceId) ?? []).filter((title) => !isManaged(title));
      const asked = confirmed?.get(deviceId);
      const ordered = confirmed ? confirmedRemediationTitles(findings, asked ?? []) : findings;
      if (asked) droppedTitles += new Set(asked.map(remediationTitleKey)).size - ordered.length;
      titleCount += ordered.length;
      if (ordered.length > 0) titles.set(deviceId, ordered);
    }
    const withoutTitles = targetDeviceIds.length - titles.size;
    targetDeviceIds = [...titles.keys()];
    const counts = { notCovered, titleCount, droppedTitles, withoutTitles };
    if (targetDeviceIds.length === 0) {
      const message = managedOn && managedOn.size > 0
        ? 'Nothing to remove: Breeze manages the software that is found on these devices'
        : 'Nothing to remove: none of this software is found on these devices now';
      return c.json({ message, queued: 0, ...counts });
    }

    let queued: number;
    try {
      // `trigger: 'manual'` is stamped server-side, never taken from the request
      // body — it is what exempts this job from the worker's arming re-check
      // (#3543). This route is already behind the execute permission, MFA, and
      // tenant/site filtering, and `enforceMode`/`autoUninstall` authorise
      // UNATTENDED remediation rather than a deliberate operator action.
      queued = await scheduleSoftwareRemediation(policy.id, targetDeviceIds, {
        trigger: 'manual',
        requestedByUserId: auth.user.id,
        titles,
      });
    } catch (error) {
      console.error(`[softwarePolicies] Failed to schedule remediation for policy ${id}:`, error);
      captureException(error);
      return c.json({ error: 'Failed to schedule remediation. Please try again.' }, 503);
    }

    if (queued > 0) {
      const CHUNK = 500;
      // All of them first, in the order in which a pass locks the same rows.
      await lockComplianceRows([], sql`(policy_id = ${policy.id}::uuid AND device_id IN (${sql.join(targetDeviceIds.map((deviceId) => sql`${deviceId}::uuid`), sql`, `)}))`);
      for (let i = 0; i < targetDeviceIds.length; i += CHUNK) {
        const chunk = targetDeviceIds.slice(i, i + CHUNK);
        await db
          .update(softwareComplianceStatus)
          .set({
            remediationStatus: 'pending',
            lastRemediationAttempt: new Date(),
          })
          .where(and(
            eq(softwareComplianceStatus.policyId, policy.id),
            inArray(softwareComplianceStatus.deviceId, chunk),
            // A job that is done by now has written its result, and that stands (#15436).
            sql`EXISTS (SELECT 1 FROM software_remediation_requests AS request
              WHERE request.policy_id = ${softwareComplianceStatus.policyId} AND request.device_id = ${softwareComplianceStatus.deviceId}
                AND request.consumed_at IS NULL AND request.expires_at > now())`,
          ));
      }
    }

    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      partnerId: policy.partnerId,
      policyId: policy.id,
      action: 'remediation_requested',
      actor: 'user',
      actorId: auth.user.id,
      details: {
        requestedCount: targetDeviceIds.length,
        ...counts,
        queued,
      },
    }).catch((err) => {
      console.error('[softwarePolicies] Audit write failed for remediation_requested:', err);
    });

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'software_policy.remediate',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: {
        requestedCount: targetDeviceIds.length,
        ...counts,
        queued,
      },
    });

    return c.json({
      message: `Remediation scheduled for ${queued} device(s)`,
      queued,
      deviceIds: targetDeviceIds,
      ...counts,
    });
  }
);
