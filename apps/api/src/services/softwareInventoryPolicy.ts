/**
 * The quick approve / deny / clear software-policy writes behind
 * routes/softwareInventory.ts, shared with the AI software tools. Moved from
 * the route (after its middleware, the canMutateOrgWideGovernance gate, MFA,
 * org resolution and the holding-org check) so both callers run the same
 * code. Writes return `{ status, body }` — exactly what the route sends. The
 * inventory reads live in softwareInventoryReads.ts and are re-exported here.
 *
 * The writes are always org-scoped: `orgId` is a concrete org resolved by
 * resolveOrgId, so they never create or modify a partner-wide (org_id NULL)
 * software policy.
 */
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  softwarePolicies,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  assertConfigPolicyCodeInEffectAllowed,
  codeAuthorityForToolCaller,
  type ConfigPolicyCodeAuthority,
} from './configPolicyCodeAuthoring';
import type { RouteAuditInput } from './auditEvents';
import { recordSoftwarePolicyAudit } from './softwarePolicyService';
import { bumpApprovalGeneration } from './approvalGeneration';
import { checkDefaultListPlacement, type SoftwarePolicyCompetitor } from './softwarePolicyCoverage';
import { defaultListLinkBringsExecutableRules, softwarePolicyExecutableRulesInForce } from './configPolicyExecutableRules';
import {
  aiCallerPamManagePolicyRefusal,
  EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE,
} from './softwarePolicyExecutableRulesAuthorization';
import { assertPamAuthority, PamLinkWriteError, policyEffectivelyCarriesPamLink } from './configPolicyPamLink';
import { policyEffectivelyArmsPatchBitLocker } from './configurationPolicy';
import { PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE } from './patchBitLockerLinkWrite';

export * from './softwareInventoryReads';

// ============================================
// Org resolution
// ============================================

export type ResolveOrgIdResult =
  | { orgId: string }
  | { error: string; status: 400 | 403 };

export function resolveOrgId(auth: AuthContext, requestedOrgId?: string): ResolveOrgIdResult {
  if (requestedOrgId) {
    const accessibleOrgIds = auth.accessibleOrgIds ?? [];
    if (auth.orgId) {
      if (requestedOrgId !== auth.orgId) {
        return { error: 'Access to this organization denied', status: 403 };
      }
      return { orgId: requestedOrgId };
    }
    if (!accessibleOrgIds.includes(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) return { orgId: auth.orgId };
  if (Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.length === 1) {
    const single = auth.accessibleOrgIds[0];
    if (single) return { orgId: single };
  }
  return { error: 'Organization context required', status: 400 };
}

// ============================================
// Config Policy Auto-Link Helper
// ============================================

/** The org's named default config policy, exactly as ensureDefaultConfigPolicyLink finds it. */
async function findDefaultConfigPolicy(orgId: string, configPolicyName: string) {
  const [configPolicy] = await db
    .select()
    .from(configurationPolicies)
    .where(
      and(
        eq(configurationPolicies.orgId, orgId),
        eq(configurationPolicies.name, configPolicyName),
        eq(configurationPolicies.status, 'active')
      )
    )
    .limit(1);
  return configPolicy;
}

export async function ensureDefaultConfigPolicyLink(
  orgId: string,
  softwarePolicyId: string,
  configPolicyName: string,
  userId: string | null,
  /**
   * Resolves the approving person's authority. Called only when the found
   * policy carries PAM settings, when the write brings the list's
   * executable rules into force, or when the new org-level assignment puts
   * BitLocker suspension into effect; absent means no person is judged (refused).
   */
  resolveAuthority?: () => Promise<ConfigPolicyCodeAuthority | null>,
  /** The write is the assistant's: refused whenever the assignment puts BitLocker suspension into effect. */
  viaAssistant = false,
): Promise<void> {
  // Find or create the named config policy for this org
  let configPolicy = await findDefaultConfigPolicy(orgId, configPolicyName);

  // The policy is found by name, and this flow assigns it to the whole
  // organization. One that runs a script, a command or a software deployment
  // (its own links or its parent's) is never put into effect from here: that
  // needs a person with the authority to author the code. One that carries
  // PAM settings (its own or its parent's) is put into effect only for a
  // person with pam.manage_policy and MFA (PamLinkWriteError otherwise).
  if (configPolicy && await policyEffectivelyCarriesPamLink(configPolicy.id)) {
    assertPamAuthority(resolveAuthority ? await resolveAuthority() : null);
  }
  if (configPolicy) await assertConfigPolicyCodeInEffectAllowed(db, configPolicy.id, null);

  if (!configPolicy) {
    [configPolicy] = await db
      .insert(configurationPolicies)
      .values({
        orgId,
        name: configPolicyName,
        description: 'Auto-created for default software policy',
        status: 'active',
        createdBy: userId,
      })
      .returning();
  }

  if (!configPolicy) return;
  const configPolicyId = configPolicy.id;

  // The link and the assignment are written, then judged on what the write
  // did, inside one savepoint so a refusal rolls both back. The unique
  // conflicts make "was missing" atomic, so an unassign or unlink that lands
  // after the caller's pre-write check (inventoryRelinkRefusal) is still
  // caught here.
  await withDbTransaction(async () => {
    // Upsert the software_policy feature link. A row comes back only when the
    // link is new or now names this list.
    const linkWritten = await db
      .insert(configPolicyFeatureLinks)
      .values({
        configPolicyId,
        featureType: 'software_policy',
        featurePolicyId: softwarePolicyId,
      })
      .onConflictDoUpdate({
        target: [configPolicyFeatureLinks.configPolicyId, configPolicyFeatureLinks.featureType],
        set: {
          featurePolicyId: softwarePolicyId,
          updatedAt: new Date(),
        },
        setWhere: sql`${configPolicyFeatureLinks.featurePolicyId} IS DISTINCT FROM ${softwarePolicyId}`,
      })
      .returning({ id: configPolicyFeatureLinks.id });

    // Ensure an org-level assignment exists. A row comes back only when it was missing.
    const assignmentWritten = await db
      .insert(configPolicyAssignments)
      .values({
        configPolicyId,
        level: 'organization',
        targetId: orgId,
        priority: 0,
        assignedBy: userId,
      })
      .onConflictDoNothing()
      .returning({ id: configPolicyAssignments.id });

    if (linkWritten.length === 0 && assignmentWritten.length === 0) return;

    // #13202: a new org-level assignment of a policy whose patch settings in
    // effect (own or inherited) turn BitLocker suspension before restarts on
    // puts it into effect on the org's Windows devices: devices.execute and
    // MFA, as on the assignment routes; the assistant is always refused. The
    // software_policy link alone changes no patch setting, so an assignment
    // already in place is not judged.
    if (assignmentWritten.length > 0 && await policyEffectivelyArmsPatchBitLocker(configPolicyId)) {
      assertBitLockerAuthority(viaAssistant ? null : resolveAuthority ? await resolveAuthority() : null);
    }

    if (!(await softwarePolicyExecutableRulesInForce(softwarePolicyId))) return;
    assertRelinkAuthority(resolveAuthority ? await resolveAuthority() : null);
  });
}

/** The re-link assigned a policy that suspends BitLocker before restarts, for a caller without the authority. */
export class DefaultListBitLockerRefusedError extends Error {
  readonly status = 403 as const;
  readonly body: { error: string; code: typeof PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE | 'MFA_REQUIRED' };

  constructor(code: typeof PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE | 'MFA_REQUIRED') {
    super(INVENTORY_BITLOCKER_MESSAGE);
    this.name = 'DefaultListBitLockerRefusedError';
    this.body = { error: INVENTORY_BITLOCKER_MESSAGE, code };
  }
}

/** devices.execute and MFA, as checkPatchBitLockerArmAllowed judges them; an agent or flow run is refused. */
function assertBitLockerAuthority(authority: ConfigPolicyCodeAuthority | null): void {
  if (!authority || authority.automationRun || authority.devicesExecute !== true) {
    throw new DefaultListBitLockerRefusedError(PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE);
  }
  if (authority.mfaSatisfied !== true) throw new DefaultListBitLockerRefusedError('MFA_REQUIRED');
}

export const INVENTORY_BITLOCKER_MESSAGE =
  'This assigns the organization\'s default software configuration policy to the whole organization, and its patch '
  + 'settings suspend BitLocker on Windows devices before each restart Breeze sends. That needs a signed-in person '
  + 'with the devices.execute permission and MFA.';

/** The re-link brought the list's executable rules into force for a person without the authority. */
export class DefaultListRelinkRefusedError extends Error {
  readonly status = 403 as const;
  readonly body: { error: string; code: 'PAM_MANAGE_POLICY_REQUIRED' | 'MFA_REQUIRED' };

  constructor(code: 'PAM_MANAGE_POLICY_REQUIRED' | 'MFA_REQUIRED') {
    const error = code === 'MFA_REQUIRED' ? EXECUTABLE_RULES_MFA_REQUIRED_MESSAGE : INVENTORY_EXECUTABLE_RULES_MESSAGE;
    super(error);
    this.name = 'DefaultListRelinkRefusedError';
    this.body = { error, code };
  }
}

/** pam.manage_policy and MFA, as aiCallerPamManagePolicyRefusal judges them; an agent or flow run is refused. */
function assertRelinkAuthority(authority: ConfigPolicyCodeAuthority | null): void {
  if (!authority || authority.automationRun || authority.pamManagePolicy !== true) {
    throw new DefaultListRelinkRefusedError('PAM_MANAGE_POLICY_REQUIRED');
  }
  if (authority.mfaSatisfied !== true) throw new DefaultListRelinkRefusedError('MFA_REQUIRED');
}

export const INVENTORY_EXECUTABLE_RULES_MESSAGE =
  'This re-links the organization\'s default software list, whose executable allow/deny rules decide elevation '
  + 'requests on every device in the organization. That requires the pam.manage_policy permission.';

/**
 * Approve/deny re-creates the default list's link and org-level assignment.
 * When that brings the list's executable rules back into force, the person
 * needs pam.manage_policy and MFA. Checked before any write, so a refused
 * person saves nothing; ensureDefaultConfigPolicyLink judges again from what
 * its write did, which a concurrent unassign or unlink cannot slip past.
 */
async function inventoryRelinkRefusal(
  auth: AuthContext,
  orgId: string,
  mode: 'allowlist' | 'blocklist',
): Promise<InventoryPolicyResult | null> {
  const policyName = mode === 'allowlist' ? 'Default Allowlist' : 'Default Blocklist';
  if (!(await defaultListLinkBringsExecutableRules(orgId, mode, policyName, `${policyName} Config`))) return null;
  const refusal = await aiCallerPamManagePolicyRefusal(auth, INVENTORY_EXECUTABLE_RULES_MESSAGE);
  return refusal ? { status: 403, body: refusal } : null;
}

export const FOREIGN_DEFAULT_CONFIG_LINK_ERROR =
  'The org\'s default allow/blocklist configuration policy carries other settings; change it in the web app';

/**
 * True when the org's named default config policy (the one
 * ensureDefaultConfigPolicyLink would reuse) carries anything besides the one
 * `software_policy` link this flow manages, or its software_policy link points
 * at a policy other than `softwarePolicyId` (null = the default software policy
 * does not exist yet, so any existing link is foreign). Absent config policy =
 * nothing foreign.
 */
async function defaultConfigPolicyHasForeignLinks(
  orgId: string,
  configPolicyName: string,
  softwarePolicyId: string | null,
): Promise<boolean> {
  const configPolicy = await findDefaultConfigPolicy(orgId, configPolicyName);
  if (!configPolicy) return false;
  const links = await db
    .select({
      featureType: configPolicyFeatureLinks.featureType,
      featurePolicyId: configPolicyFeatureLinks.featurePolicyId,
    })
    .from(configPolicyFeatureLinks)
    .where(eq(configPolicyFeatureLinks.configPolicyId, configPolicy.id));
  return links.some((link) =>
    link.featureType !== 'software_policy' || link.featurePolicyId !== softwarePolicyId,
  );
}

// ============================================
// Quick approve / deny / clear
// ============================================

export type InventoryPolicyResult = {
  status: ContentfulStatusCode;
  body: Record<string, unknown>;
};

type InventoryPolicyWriteParams = {
  auth: AuthContext;
  /** Resolved by resolveOrgId and already checked against the holding org. */
  orgId: string;
  softwareName: string;
  vendor?: string;
  /**
   * The acting user: stamped as createdBy / assignedBy and as the
   * software_policy_audit actor_id (a users FK). The route passes
   * `auth.user.id`; an AI caller passes the user it acts for.
   */
  actorUserId: string | null;
  /** software_policy_audit.actor; default 'user' (the REST value). */
  actor?: 'user' | 'ai';
  audit: (event: RouteAuditInput) => void;
};

type InventoryListWriteParams = InventoryPolicyWriteParams & {
  /**
   * Refuse (409, nothing written) when the org's default allow/blocklist
   * config policy already carries settings this flow does not manage. Default
   * false (the route passes nothing).
   */
  refuseForeignConfigLink?: boolean;
};

type DefaultListRules = { software: Array<{ name: string; vendor?: string }>; allowUnknown?: boolean };

/**
 * The approve / deny success answer. `overrides` (only when non-empty) names
 * the software policies a newly created org default now wins devices from —
 * e.g. a partner-wide policy (#9635), so the caller can say so.
 */
function listWriteSuccess(created: boolean, policyId: string, overrides: SoftwarePolicyCompetitor[]): InventoryPolicyResult {
  const body: Record<string, unknown> = { success: true, policyId };
  if (overrides.length > 0) body.overrides = overrides;
  return { status: created ? 201 : 200, body };
}

/**
 * Re-links the org's default list (ensureDefaultConfigPolicyLink). A failure
 * never undoes the saved entry; the answer says the link was not written, and
 * why when the person lacks the authority for PAM settings the default config
 * policy carries.
 */
async function relinkDefaultList(
  params: InventoryPolicyWriteParams,
  softwarePolicyId: string,
  configPolicyName: string,
): Promise<{ linked: true } | { linked: false; error: string; code?: string }> {
  try {
    await ensureDefaultConfigPolicyLink(
      params.orgId, softwarePolicyId, configPolicyName, params.actorUserId,
      () => codeAuthorityForToolCaller(params.auth),
      (params.actor ?? 'user') === 'ai',
    );
    return { linked: true };
  } catch (err) {
    console.warn(`[softwareInventory] Failed to auto-link config policy ${configPolicyName}:`, err);
    if (
      err instanceof PamLinkWriteError
      || err instanceof DefaultListRelinkRefusedError
      || err instanceof DefaultListBitLockerRefusedError
    ) {
      return { linked: false, ...err.body };
    }
    return { linked: false, error: DEFAULT_LINK_FAILED_MESSAGE };
  }
}

const DEFAULT_LINK_FAILED_MESSAGE =
  'The entry was saved, but the organization\'s default configuration policy could not be linked to it.';

/** The approve / deny answer when the re-link did not happen. */
function linkNotWritten(
  params: InventoryPolicyWriteParams,
  success: InventoryPolicyResult,
  link: { linked: false; error: string; code?: string },
  listName: string,
  policyId: string,
): InventoryPolicyResult {
  if ((params.actor ?? 'user') !== 'ai') {
    // REST keeps its success answer for the saved entry, and says what was not done.
    return { status: success.status, body: { ...success.body, defaultConfigPolicyLink: link } };
  }
  // W12 review: the AI path must not report success when devices will never
  // receive the policy (the entry and its audit rows are written; the org link
  // is what failed).
  if (link.code) {
    return {
      status: 403,
      body: {
        error: `The ${listName} entry was saved but not linked to the organization: ${link.error}`,
        code: link.code,
        policyId,
      },
    };
  }
  return { status: 503, body: { error: `The ${listName} entry was saved but could not be linked to the organization; retry the same request`, policyId } };
}

/** POST /approve — add the title to the org's "Default Allowlist" (find or create). */
export async function approveInventorySoftware(params: InventoryListWriteParams): Promise<InventoryPolicyResult> {
  const { orgId, softwareName, vendor, actorUserId, audit } = params;
  const actor = params.actor ?? 'user';

  const relinkRefusal = await inventoryRelinkRefusal(params.auth, orgId, 'allowlist');
  if (relinkRefusal) return relinkRefusal;

  // #9635: refuse rather than feed a list that would govern no device.
  const placement = await checkDefaultListPlacement({
    orgId, mode: 'allowlist', policyName: 'Default Allowlist', configPolicyName: 'Default Allowlist Config',
  });
  if (!placement.ok) return { status: 409, body: placement.body };

  // Find or create "Default Allowlist" policy. The row is locked FOR UPDATE
  // while its rules JSON is read-modified-written, so two concurrent
  // approvals cannot lose an update.
  const outcome = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(softwarePolicies)
      .where(
        and(
          eq(softwarePolicies.orgId, orgId),
          eq(softwarePolicies.name, 'Default Allowlist'),
          eq(softwarePolicies.mode, 'allowlist'),
          // #6960: never adopt a policy generated from a config policy.
          isNull(softwarePolicies.managedByLinkId)
        )
      )
      .limit(1)
      .for('update');

    // Judged again on the locked row: an edit that put the list's executable
    // rules in force after the first check (above) committed before this lock,
    // or waits on it until the re-link below has been written.
    const lockedRefusal = await inventoryRelinkRefusal(params.auth, orgId, 'allowlist');
    if (lockedRefusal) return { refusal: lockedRefusal };

    if (
      params.refuseForeignConfigLink &&
      await defaultConfigPolicyHasForeignLinks(orgId, 'Default Allowlist Config', existing?.id ?? null)
    ) {
      return { refused: true as const };
    }

    if (existing) {
      const rules = existing.rules as DefaultListRules;
      // Check if already present
      const alreadyExists = rules.software.some(
        (r) => r.name.toLowerCase() === softwareName.toLowerCase() &&
               (r.vendor ?? '').toLowerCase() === (vendor ?? '').toLowerCase()
      );

      if (!alreadyExists) {
        rules.software.push({ name: softwareName, vendor: vendor || undefined });
        await tx
          .update(softwarePolicies)
          .set({
            rules,
            updatedAt: new Date(),
            // Site-ceiling gate contract §3: editing the default allowlist/
            // blocklist rules is a governing edit a queued compliance job
            // needs to detect.
            approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
          })
          .where(eq(softwarePolicies.id, existing.id));
      }
      return { policy: existing, created: false };
    }

    // Create new default allowlist policy
    const [created] = await tx
      .insert(softwarePolicies)
      .values({
        orgId,
        name: 'Default Allowlist',
        description: 'Auto-created allowlist for approved software',
        mode: 'allowlist',
        rules: {
          software: [{ name: softwareName, vendor: vendor || undefined }],
          allowUnknown: false,
        },
        isActive: true,
        enforceMode: false,
        createdBy: actorUserId,
      })
      .returning();
    return { policy: created!, created: true };
  });

  if ('refusal' in outcome && outcome.refusal) return outcome.refusal;
  if ('refused' in outcome) {
    return { status: 409, body: { error: FOREIGN_DEFAULT_CONFIG_LINK_ERROR } };
  }
  const { policy, created } = outcome;

  // Ensure config policy link exists (auto-link a new policy so devices can
  // receive it)
  const link = await relinkDefaultList(params, policy.id, 'Default Allowlist Config');

  const details = created
    ? { softwareName, vendor: vendor || null, mode: 'allowlist', created: true }
    : { softwareName, vendor: vendor || null, mode: 'allowlist' };

  recordSoftwarePolicyAudit({
    orgId,
    policyId: policy.id,
    action: 'inventory_approve',
    actor,
    actorId: actorUserId,
    details,
  }).catch((err) => {
    console.error('[softwareInventory] Audit write failed for inventory_approve:', err);
  });

  audit({
    orgId,
    action: 'software_policy.inventory_approve',
    resourceType: 'software_policy',
    resourceId: policy.id,
    resourceName: policy.name,
    details,
  });

  const success = listWriteSuccess(created, policy.id, placement.overrides);
  return link.linked ? success : linkNotWritten(params, success, link, 'allowlist', policy.id);
}

/** POST /deny — add the title to the org's "Default Blocklist" (find or create). */
export async function denyInventorySoftware(params: InventoryListWriteParams): Promise<InventoryPolicyResult> {
  const { orgId, softwareName, vendor, actorUserId, audit } = params;
  const actor = params.actor ?? 'user';

  const relinkRefusal = await inventoryRelinkRefusal(params.auth, orgId, 'blocklist');
  if (relinkRefusal) return relinkRefusal;

  // #9635: refuse rather than feed a list that would govern no device.
  const placement = await checkDefaultListPlacement({
    orgId, mode: 'blocklist', policyName: 'Default Blocklist', configPolicyName: 'Default Blocklist Config',
  });
  if (!placement.ok) return { status: 409, body: placement.body };

  // Find or create "Default Blocklist" policy, locked FOR UPDATE across the
  // rules read-modify-write (see approveInventorySoftware).
  const outcome = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(softwarePolicies)
      .where(
        and(
          eq(softwarePolicies.orgId, orgId),
          eq(softwarePolicies.name, 'Default Blocklist'),
          eq(softwarePolicies.mode, 'blocklist'),
          // #6960: never adopt a policy generated from a config policy.
          isNull(softwarePolicies.managedByLinkId)
        )
      )
      .limit(1)
      .for('update');

    // Judged again on the locked row: an edit that put the list's executable
    // rules in force after the first check (above) committed before this lock,
    // or waits on it until the re-link below has been written.
    const lockedRefusal = await inventoryRelinkRefusal(params.auth, orgId, 'blocklist');
    if (lockedRefusal) return { refusal: lockedRefusal };

    if (
      params.refuseForeignConfigLink &&
      await defaultConfigPolicyHasForeignLinks(orgId, 'Default Blocklist Config', existing?.id ?? null)
    ) {
      return { refused: true as const };
    }

    if (existing) {
      const rules = existing.rules as DefaultListRules;
      const alreadyExists = rules.software.some(
        (r) => r.name.toLowerCase() === softwareName.toLowerCase() &&
               (r.vendor ?? '').toLowerCase() === (vendor ?? '').toLowerCase()
      );

      if (!alreadyExists) {
        rules.software.push({ name: softwareName, vendor: vendor || undefined });
        await tx
          .update(softwarePolicies)
          .set({
            rules,
            updatedAt: new Date(),
            // Site-ceiling gate contract §3: editing the default allowlist/
            // blocklist rules is a governing edit a queued compliance job
            // needs to detect.
            approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
          })
          .where(eq(softwarePolicies.id, existing.id));
      }
      return { policy: existing, created: false };
    }

    const [created] = await tx
      .insert(softwarePolicies)
      .values({
        orgId,
        name: 'Default Blocklist',
        description: 'Auto-created blocklist for denied software',
        mode: 'blocklist',
        rules: {
          software: [{ name: softwareName, vendor: vendor || undefined }],
        },
        isActive: true,
        enforceMode: false,
        createdBy: actorUserId,
      })
      .returning();
    return { policy: created!, created: true };
  });

  if ('refusal' in outcome && outcome.refusal) return outcome.refusal;
  if ('refused' in outcome) {
    return { status: 409, body: { error: FOREIGN_DEFAULT_CONFIG_LINK_ERROR } };
  }
  const { policy, created } = outcome;

  // Ensure config policy link exists (auto-link a new policy so devices can
  // receive it)
  const link = await relinkDefaultList(params, policy.id, 'Default Blocklist Config');

  const details = created
    ? { softwareName, vendor: vendor || null, mode: 'blocklist', created: true }
    : { softwareName, vendor: vendor || null, mode: 'blocklist' };

  recordSoftwarePolicyAudit({
    orgId,
    policyId: policy.id,
    action: 'inventory_deny',
    actor,
    actorId: actorUserId,
    details,
  }).catch((err) => {
    console.error('[softwareInventory] Audit write failed for inventory_deny:', err);
  });

  audit({
    orgId,
    action: 'software_policy.inventory_deny',
    resourceType: 'software_policy',
    resourceId: policy.id,
    resourceName: policy.name,
    details,
  });

  const success = listWriteSuccess(created, policy.id, placement.overrides);
  return link.linked ? success : linkNotWritten(params, success, link, 'blocklist', policy.id);
}

/** POST /clear — remove the title from the org's Default Allowlist and Default Blocklist. */
export async function clearInventorySoftware(params: InventoryPolicyWriteParams): Promise<InventoryPolicyResult> {
  const { orgId, softwareName, vendor, actorUserId, audit } = params;
  const actor = params.actor ?? 'user';

  // Remove from both Default Allowlist and Default Blocklist, with both rows
  // locked FOR UPDATE across the rules read-modify-write.
  const changed = await db.transaction(async (tx) => {
    const defaults = await tx
      .select()
      .from(softwarePolicies)
      .where(
        and(
          eq(softwarePolicies.orgId, orgId),
          eq(softwarePolicies.isActive, true),
          sql`${softwarePolicies.name} IN ('Default Allowlist', 'Default Blocklist')`,
          isNull(softwarePolicies.managedByLinkId)
        )
      )
      .for('update');

    const changedPolicies: Array<(typeof defaults)[number]> = [];
    for (const policy of defaults) {
      const rules = policy.rules as DefaultListRules;
      if (!rules?.software) continue;

      const before = rules.software.length;
      rules.software = rules.software.filter(
        (r) =>
          !(r.name.toLowerCase() === softwareName.toLowerCase() &&
            (r.vendor ?? '').toLowerCase() === (vendor ?? '').toLowerCase())
      );

      if (rules.software.length < before) {
        await tx
          .update(softwarePolicies)
          .set({
            rules,
            updatedAt: new Date(),
            // Site-ceiling gate contract §3: editing the default allowlist/
            // blocklist rules is a governing edit a queued compliance job
            // needs to detect.
            approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
          })
          .where(eq(softwarePolicies.id, policy.id));
        changedPolicies.push(policy);
      }
    }
    return changedPolicies;
  });

  for (const policy of changed) {
    recordSoftwarePolicyAudit({
      orgId,
      policyId: policy.id,
      action: 'inventory_clear',
      actor,
      actorId: actorUserId,
      details: { softwareName, vendor: vendor || null, mode: policy.mode },
    }).catch((err) => {
      console.error('[softwareInventory] Audit write failed for inventory_clear:', err);
    });

    audit({
      orgId,
      action: 'software_policy.inventory_clear',
      resourceType: 'software_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: { softwareName, vendor: vendor || null, mode: policy.mode },
    });
  }

  return { status: 200, body: { success: true, cleared: changed.length > 0 } };
}
