import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import type { AuthContext } from '../../middleware/auth';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { checkHpCmslWriteAllowed } from './hpCmslGate';
import { db } from '../../db';
import { organizations } from '../../db/schema';
import {
  createConfigPolicy,
  getConfigPolicy,
  listConfigPolicies,
  updateConfigPolicy,
  deleteConfigPolicy,
  listEligibleParentPolicies,
  canManagePartnerWidePolicies,
  PartnerWideWriteDeniedError,
  InvalidParentPolicyError,
  PolicyHasChildrenError,
  parentPolicyEnablesHpCmslCollection,
  parentPolicyArmsOemUpdates,
  parentPolicyArmsPatchBitLocker,
  parentPolicyArmsSecurityAgents,
  parentPolicyCarriesPamLink,
  parentPolicyRunsDeviceActingAutomation,
  parentPolicyBringsExecutableRules,
  policyViewerAccess,
  readablePolicyIds,
} from '../../services/configurationPolicy';
import { checkOemUpdatesArmAllowed } from './oemUpdatesGate';
import { checkPatchBitLockerArmAllowed } from './patchBitLockerGate';
import { checkSecurityAgentsArmAllowed } from './securityAgentsGate';
import { checkAddArming } from './assignmentGates';
import { checkPamLinkWriteAllowed, policyCarriesPamLink } from './pamLinkGate';
import { PamLinkWriteError } from '../../services/configPolicyPamLink';
import { codeAuthorityFor, ConfigPolicyCodeAuthoringError } from '../../services/configPolicyCodeAuthoring';
import { checkAutomationReachAllowed } from './automationExecuteGate';
import { checkExecutableRulesArmAllowed } from './executableRulesGate';
import { parentPolicySoftwareChange } from '../../services/configPolicyAutomaticSoftwareChange';
import { checkAutomaticSoftwareChangeAllowed } from './automaticSoftwareChangeGate';
import { loadAppliesToSummaries } from '../../services/configPolicyAppliesTo';
import { copyConfigPolicy, ConfigPolicyCopyRefusedError } from '../../services/configPolicyCopy';
import { invalidateRemoteAccessCache } from '../../services/remoteAccessPolicy';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import {
  createConfigPolicySchema,
  copyConfigPolicySchema,
  updateConfigPolicySchema,
  listConfigPoliciesSchema,
  idParamSchema,
  eligibleParentsQuerySchema,
} from './schemas';

export const crudRoutes = new Hono();
const requireConfigPolicyRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireConfigPolicyWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);

// GET / — list configuration policies
crudRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  zValidator('query', listConfigPoliciesSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const query = c.req.valid('query');
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(Math.max(1, Number(query.limit) || 25), 100);

    // W03a: the org a list is filtered to must be one the caller can access.
    if (query.appliesToOrgId && !auth.canAccessOrg(query.appliesToOrgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }

    const result = await listConfigPolicies(auth, {
      status: query.status,
      search: query.search,
      orgId: query.orgId,
      appliesToOrgId: query.appliesToOrgId,
      notApplied: query.notApplied === 'true',
      featureType: query.featureType,
      sort: query.sort,
      order: query.order,
    }, { page, limit });

    // Applies-to summary (#12306 W01a). Merged here, not in listConfigPolicies,
    // because that service also feeds AI tools whose output must not grow (D3).
    // Only the page's ids, read in the caller's own request context. A row the
    // read model did not return carries no `appliesTo`, which the web treats as
    // unknown rather than "Not applied".
    const summaries = await loadAppliesToSummaries(auth, result.data.map((row) => row.id));
    return c.json({
      ...result,
      data: result.data.map((row) => {
        const appliesTo = summaries.get(row.id);
        // As in GET /:id. Decided from the caller and the row's owner: no read.
        const access = policyViewerAccess(auth, row);
        return appliesTo ? { ...row, appliesTo, access } : { ...row, access };
      }),
    });
  }
);

// POST / — create configuration policy
crudRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('json', createConfigPolicySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const data = c.req.valid('json');

    // A parent the caller may not read is refused with the same 400 as every
    // other invalid parent (W03a). Without this, naming any MSP-managed policy
    // id as the parent of a new org-owned policy would make that parent
    // readable through D14 clause 5. It runs before the parent gates below,
    // whose 403s would otherwise reveal a hidden parent's armed state.
    if (data.parentPolicyId) {
      const [readable] = await readablePolicyIds(auth, [data.parentPolicyId]);
      if (!readable) {
        const err = new InvalidParentPolicyError();
        return c.json({ error: err.code, message: err.message }, 400);
      }
    }

    // #5511 W02 (contract D4): gating follows EFFECTIVENESS, not the verb.
    // Creating a child of a parent whose warranty link collects HP warranty
    // data makes that collection effective on the new policy immediately — the
    // same capability POST /:id/features gates, reached through a second door.
    // parentPolicyId is create-only (the update schema strips it), so this is
    // the only re-parenting door there is.
    if (data.parentPolicyId && await parentPolicyEnablesHpCmslCollection(data.parentPolicyId)) {
      const gate = checkHpCmslWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #11070: the same door for vendor updates. A child inherits its parent's
    // oem_updates link whole, so a child of an armed parent is armed on creation.
    if (data.parentPolicyId && await parentPolicyArmsOemUpdates(data.parentPolicyId)) {
      const gate = checkOemUpdatesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #13202: the same door for BitLocker suspension before restarts. A child
    // inherits its parent's patch link whole, so a child of a parent with it on
    // has it on from creation.
    if (data.parentPolicyId && await parentPolicyArmsPatchBitLocker(data.parentPolicyId)) {
      const gate = checkPatchBitLockerArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // The same door for security agents: a child inherits its parent's
    // security_agents link whole, so a child of a parent that enables a vendor
    // installs it wherever the child is assigned.
    if (data.parentPolicyId && await parentPolicyArmsSecurityAgents(data.parentPolicyId)) {
      const gate = checkSecurityAgentsArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // The same door for PAM: a child inherits its parent's pam link whole, so
    // a child of a parent that carries one takes its PAM settings wherever the
    // child is assigned. Needs pam.manage_policy + MFA, like writing the link.
    if (data.parentPolicyId && await parentPolicyCarriesPamLink(data.parentPolicyId)) {
      const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // #13622 (Strix, round 2): the same door for automations. A child inherits
    // its parent's automation link whole, so a child of a parent whose
    // automation runs a script or command or deploys software runs it too.
    if (data.parentPolicyId && await parentPolicyRunsDeviceActingAutomation(data.parentPolicyId)) {
      const gate = checkAutomationReachAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // The same door for executable rules: a child inherits its parent's
    // software_policy link whole, so a child of a parent whose linked software
    // policy has executable allow/deny rules in force applies them wherever the
    // child is assigned. Needs pam.manage_policy + MFA, like writing the link.
    if (data.parentPolicyId && await parentPolicyBringsExecutableRules(data.parentPolicyId)) {
      const gate = checkExecutableRulesArmAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // The same door for a parent's linked software policy that uninstalls or
    // installs software by itself: it does so wherever the child is assigned.
    // Needs devices.execute + MFA, like arming the software policy.
    const softwareChange = data.parentPolicyId ? await parentPolicySoftwareChange(data.parentPolicyId) : null;
    if (softwareChange) {
      const gate = checkAutomaticSoftwareChangeAllowed(auth, c.get('permissions') as UserPermissions | undefined, softwareChange);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    // Partner-wide / all-orgs policy (#1724). The partner is ALWAYS derived from
    // the caller's own token — never from a client-supplied value — so a caller
    // cannot create a policy owned by another partner. Org-scope callers have no
    // partner of their own and cannot own partner-wide policies.
    if (data.ownerScope === 'partner') {
      if (!auth.partnerId) {
        return c.json({ error: 'Partner-wide policies require partner scope' }, 403);
      }
      // Guard: partner-wide policies affect devices in ALL orgs under the partner.
      // A user with orgAccess='selected' or 'none' only has visibility into a
      // subset of orgs — granting them partner-wide policy create would silently
      // push config (remote_access, PAM, monitoring, patch) to orgs they cannot
      // access. Only orgAccess='all' partner users (and system scope) may create
      // partner-wide policies. The same gate protects update/delete (enforced in
      // the service) and feature-link/assignment writes (route gates).
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: 'Partner-wide policies require full partner org access (orgAccess must be "all")' }, 403);
      }
      let policy;
      try {
        policy = await createConfigPolicy({ partnerId: auth.partnerId }, data, auth.user.id);
      } catch (err) {
        if (err instanceof InvalidParentPolicyError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
      writeRouteAudit(c, {
        orgId: null,
        action: 'config_policy.create',
        resourceType: 'configuration_policy',
        resourceId: policy.id,
        resourceName: policy.name,
        // Library model (#2280): partner-owned policies are created empty and
        // applied via explicit assignments on the Organizations panel.
        details: {
          ownerScope: 'partner',
          partnerId: auth.partnerId,
          parentPolicyId: policy.parentPolicyId ?? null,
        },
      });
      return c.json(policy, 201);
    }

    let orgId = data.orgId;
    if (auth.scope === 'organization') {
      // Org scope always owns the policy in its own org — a client-supplied
      // orgId is ignored so an org user can't create a policy in another org.
      if (!auth.orgId) return c.json({ error: 'Organization context required' }, 403);
      orgId = auth.orgId;
    } else if (auth.scope === 'partner') {
      if (!orgId) {
        const accessibleOrgs = auth.accessibleOrgIds ?? [];
        const [onlyOrg] = accessibleOrgs;
        if (accessibleOrgs.length === 1 && onlyOrg) {
          orgId = onlyOrg;
        } else {
          // Distinguish "nothing to own it" from "ambiguous which org" so the
          // caller gets an actionable message rather than a misleading one.
          return c.json(
            {
              error:
                accessibleOrgs.length === 0
                  ? 'No accessible organization to own this policy'
                  : 'orgId is required when the partner has multiple organizations',
            },
            400
          );
        }
      }
      if (!auth.canAccessOrg(orgId)) return c.json({ error: 'Access to this organization denied' }, 403);
    } else if (auth.scope === 'system') {
      if (!orgId) return c.json({ error: 'orgId is required' }, 400);
      // System scope bypasses the org-access checks above, so a non-existent
      // orgId would otherwise fail as a raw FK 500 at insert time. Surface a
      // clean 404 instead. (System context sees all orgs — no RLS filter.)
      const [org] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      if (!org) return c.json({ error: 'Organization not found' }, 404);
    }

    // Org-owned policies are intentionally NOT auto-assigned: an org policy is
    // commonly meant for a specific site/group/device, so auto-assigning it at
    // the org level would silently over-apply to every device in the org.
    // Library policies (#2280) — org-owned or partner-owned — are always
    // created empty; the user assigns them to a target explicitly afterward.
    let policy;
    try {
      policy = await createConfigPolicy({ orgId: orgId as string }, data, auth.user.id);
    } catch (err) {
      // One 400 for not-found / not-eligible / cross-tenant / has-own-parent, so
      // the response is not an existence oracle for policy ids.
      if (err instanceof InvalidParentPolicyError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }

    writeRouteAudit(c, {
      orgId: policy.orgId,
      action: 'config_policy.create',
      resourceType: 'configuration_policy',
      resourceId: policy.id,
      resourceName: policy.name,
      details: { parentPolicyId: policy.parentPolicyId ?? null },
    });

    return c.json(policy, 201);
  }
);

// GET /eligible-parents — root policies this caller could inherit from.
//
// MUST stay above `GET /:id`, or Hono captures "eligible-parents" as an id.
// Returns NAMES ONLY. For an org-scoped caller this includes their partner's
// partner-wide policies that apply to their organization (W03a read rule), so
// an org tech can inherit the MSP baseline that governs them.
crudRoutes.get(
  '/eligible-parents',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  zValidator('query', eligibleParentsQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const sel = c.req.valid('query');

    if (sel.ownerScope === 'partner') {
      // An org token carries a partnerId but has no business enumerating the
      // partner library as a partner-wide author would.
      if (!auth.partnerId || auth.scope === 'organization') {
        return c.json({ error: 'Partner scope required' }, 403);
      }
    } else if (!auth.canAccessOrg(sel.orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }

    return c.json({ data: await listEligibleParentPolicies(auth, sel) });
  }
);

// GET /:id — get configuration policy with feature links
crudRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id } = c.req.valid('param');

    // The read predicate (W03a): an org admin opens the MSP-managed policies
    // that apply to its organization, read-only; `access` says why it cannot
    // edit, so the page can state the reason up front.
    const policy = await getConfigPolicy(id, auth, { access: 'read' });
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    const access = policyViewerAccess(auth, policy);
    // After the 404, never before: an invisible policy loads nothing (D3).
    const appliesTo = (await loadAppliesToSummaries(auth, [policy.id])).get(policy.id);
    return c.json(appliesTo ? { ...policy, appliesTo, access } : { ...policy, access });
  }
);

// POST /:id/copy — copy a policy, to the same owner or to another
// organization or the MSP (#12309, #11776). The copy is always inactive and
// applies nowhere. `dryRun: true` answers what would be carried and what left
// behind, and writes nothing. The service (services/configPolicyCopy.ts) owns
// every gate: the read predicate on the source, write access to the new owner
// from this body (canManagePartnerWidePolicies for the MSP), the parent, and
// each carried link's arming gates with this caller's own permissions.
crudRoutes.post(
  '/:id/copy',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', copyConfigPolicySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    let result;
    try {
      result = await copyConfigPolicy(auth, id, data, {
        permissions: c.get('permissions') as UserPermissions | undefined,
      });
    } catch (err) {
      if (err instanceof ConfigPolicyCopyRefusedError) return c.json(err.body, err.status);
      throw err;
    }
    if (result.dryRun) return c.json(result);

    writeRouteAudit(c, {
      orgId: result.orgId,
      action: 'config_policy.copy',
      resourceType: 'configuration_policy',
      resourceId: result.policyId,
      resourceName: data.name,
      details: {
        sourcePolicyId: id,
        ownerScope: data.ownerScope,
        dropped: result.dropped.map((d) => d.featureType),
      },
    });
    return c.json(result, 201);
  }
);

// PATCH /:id — update configuration policy metadata
crudRoutes.patch(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', updateConfigPolicySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    if (Object.keys(data).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    // Activating a policy brings every one of its assignments into force at
    // once, so it runs the assignment-add arming check (HP CMSL #5511, vendor
    // updates #11070, BitLocker suspension #13202, security agents, executable rules, automatic uninstalls and installs, PAM, device-acting
    // automations #13622) over the policy
    // as it stands. Only an actual change to active is gated. Taking an active
    // policy out of force (inactive or archived) is gated only for PAM: its
    // devices then follow the next policy's PAM settings or the organization's
    // fallback, which can switch elevation capture on or off. An unreadable
    // policy falls through to the service's own 404.
    if (data.status !== undefined) {
      const current = await getConfigPolicy(id, auth);
      if (current && (data.status === 'active') !== (current.status === 'active')) {
        if (data.status === 'active') {
          const gate = await checkAddArming(auth, c.get('permissions') as UserPermissions | undefined, current);
          if (!gate.ok) return c.json(gate.body, gate.status);
        } else if (policyCarriesPamLink(current)) {
          const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
          if (!gate.allowed) return c.json(gate.body, 403);
        }
      }
    }

    let updated;
    try {
      // Activating a policy that runs a script, a command or a software
      // deployment needs the caller's authority to author that code (the
      // shared check in updateConfigPolicy; configPolicyCodeAuthoring.ts).
      updated = await updateConfigPolicy(id, data, auth, undefined, {
        codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined),
      });
    } catch (err) {
      if (err instanceof PartnerWideWriteDeniedError) return c.json({ error: err.message }, 403);
      if (err instanceof ConfigPolicyCodeAuthoringError) return c.json(err.body, err.status);
      if (err instanceof PamLinkWriteError) return c.json(err.body, err.status);
      throw err;
    }
    if (!updated) return c.json({ error: 'Configuration policy not found' }, 404);

    invalidateRemoteAccessCache();

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'config_policy.update',
      resourceType: 'configuration_policy',
      resourceId: updated.id,
      resourceName: updated.name,
      details: { changedFields: Object.keys(data) },
    });

    return c.json(updated);
  }
);

// DELETE /:id — delete configuration policy (cascades)
crudRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id } = c.req.valid('param');

    // PAM: deleting a policy that carries a pam link (own or inherited) hands
    // its devices to the next policy's settings or the organization's
    // fallback. Needs pam.manage_policy + MFA; the service judges the same
    // authority again. An unreadable policy falls through to the 404.
    const current = await getConfigPolicy(id, auth);
    if (current && policyCarriesPamLink(current)) {
      const gate = checkPamLinkWriteAllowed(auth, c.get('permissions') as UserPermissions | undefined);
      if (!gate.allowed) return c.json(gate.body, 403);
    }

    let deleted;
    try {
      deleted = await deleteConfigPolicy(id, auth, { codeAuthority: codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined) });
    } catch (err) {
      if (err instanceof PartnerWideWriteDeniedError) return c.json({ error: err.message }, 403);
      if (err instanceof PamLinkWriteError) return c.json(err.body, err.status);
      // The next policy in line runs code the caller may not author.
      if (err instanceof ConfigPolicyCodeAuthoringError) return c.json(err.body, err.status);
      // Deleting a baseline would un-configure every policy inheriting from it.
      // Name the blockers so the confirm modal can explain the refusal.
      if (err instanceof PolicyHasChildrenError) {
        return c.json({ error: err.code, children: err.children }, 409);
      }
      throw err;
    }
    if (!deleted) return c.json({ error: 'Configuration policy not found' }, 404);

    invalidateRemoteAccessCache();

    writeRouteAudit(c, {
      orgId: deleted.orgId,
      action: 'config_policy.delete',
      resourceType: 'configuration_policy',
      resourceId: deleted.id,
      resourceName: deleted.name,
    });

    return c.json({ success: true });
  }
);
