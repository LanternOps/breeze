import { Hono, type Context } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { eq, and, desc, asc, notInArray } from 'drizzle-orm';
import { db } from '../db';
import { drPlans, drPlanGroups, drExecutions } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import {
  drPlanCreateSchema,
  drPlanUpdateSchema,
  drGroupCreateSchema,
  drGroupUpdateSchema,
  drExecutionTriggerSchema,
  drExecutionsQuerySchema,
} from './backup/schemas';
import { PERMISSIONS, canAccessSite, hasPermission, type UserPermissions } from '../services/permissions';
import type { AuthContext } from '../middleware/auth';
import { isSiteRestrictedPrincipalKind } from '../services/resilienceSiteAuthorization';
import {
  classifyDrExecutionAuthorizationError,
  createDrExecutionAndEnqueue,
  DrPlanDefinitionError,
} from '../services/drExecutionService';
import { isBareMetalRebuildConfig } from '../services/drBareMetalRebuildStep';
import { DR_STEP_TYPE_UNAVAILABLE } from '../services/drStepFeature';
import { decodeDrExecutionCursor, drExecutionPage, drExecutionsAfter } from '../services/drExecutionCursor';
import { drAnswerView, recordedDrExecutionGroups } from '../services/drExecutionView';
import { cancelWaitingDrWork } from '../services/drRunStop';
import {
  proposedDrGroupDevicesDenial,
  storedDrGroupDevicesDenial,
  type DrGroupDeviceDenial,
  type DrGroupDeviceFields,
  type DrNamedDevice,
} from '../services/drGroupDevices';
import {
  addDrPlanGroup,
  createDrPlan,
  deleteDrPlanGroup,
  DEPENDENCY_RUNS_LATER_MESSAGE,
  DEPENDS_ON_GROUP_DENIED,
  DR_PLAN_EXECUTION_IN_PROGRESS,
  GROUP_HAS_DEPENDENTS_MESSAGE,
  updateDrPlan,
  updateDrPlanGroup,
  type DrPlanChanges,
  type DrPlanGroupChanges,
  type DrPlanWriteResult,
} from '../services/drPlanWrites';
import {
  drGroupsReadable,
  drReadSiteCeiling,
  filterReadableDrExecutions,
  filterReadableDrPlans,
  scanReadableDrRows,
  type DrReadCursor,
} from '../services/drReadAuthorization';

export const drRoutes = new Hono();
const requireDrRead = requirePermission(
  PERMISSIONS.DEVICES_READ.resource,
  PERMISSIONS.DEVICES_READ.action,
);
const requireDrWrite = requirePermission(
  PERMISSIONS.DEVICES_WRITE.resource,
  PERMISSIONS.DEVICES_WRITE.action,
);
const requireDrExecute = requirePermission(
  PERMISSIONS.DEVICES_EXECUTE.resource,
  PERMISSIONS.DEVICES_EXECUTE.action,
);

drRoutes.use('*', authMiddleware);

const idParamSchema = z.object({ id: z.string().guid() });
const groupParamSchema = z.object({ id: z.string().guid(), gid: z.string().guid() });

const DEVICE_DENIAL_ERROR: Record<DrGroupDeviceDenial, string> = {
  outside_org: 'One or more devices do not belong to this organization',
  site_access_denied: 'site_access_denied',
};

function denyDeviceScope(c: Context, denial: DrGroupDeviceDenial) {
  return c.json({ error: DEVICE_DENIAL_ERROR[denial] }, 403);
}

/** The site grant the DR read views apply (services/drReadAuthorization.ts). */
function readSiteGrant(c: Context): string[] | undefined {
  return (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds;
}

/**
 * The caller's site restriction, or null when they carry none.
 *
 * RLS enforces the org axis but has no concept of a site, so for every route in
 * this file the app layer is the ONLY barrier between a site-restricted
 * technician and another site's disaster-recovery configuration (#3653). The
 * shape mirrors `resolveRouteAuthorizedDeviceIds` in
 * routes/backup/resilienceAuthorization.ts so both read the grant identically.
 */
function siteRestriction(c: Context): UserPermissions | null {
  // authMiddleware runs on '*' before every handler here, so auth is always set.
  const auth = c.get('auth') as AuthContext;
  // An unrecognised principal kind reads as unrestricted here because every
  // route in this file is already behind authMiddleware + requirePermission.
  // `drReadSiteCeiling` (services/drReadAuthorization.ts) deliberately DENIES
  // the same kind, because it is also reached by shared AI/MCP and autonomous
  // tool execution where no such middleware runs. The asymmetry is intentional;
  // converging the two is a security change, not a cleanup.
  if (!isSiteRestrictedPrincipalKind(auth.principal?.kind)) return null;

  // Fall back to the token's own grant rather than treating a missing
  // `permissions` as "unrestricted". Every route here is behind
  // requirePermission, which always publishes it — but a route added later
  // without that middleware would otherwise fail OPEN on a boundary Postgres
  // does not enforce. Mirrors authorizeRouteResilienceResources.
  const permissions = (c.get('permissions') as UserPermissions | undefined) ?? {
    permissions: [],
    partnerId: auth.partnerId,
    orgId: auth.orgId,
    roleId: '',
    scope: auth.scope,
    allowedSiteIds: auth.allowedSiteIds,
  };

  return permissions.allowedSiteIds ? permissions : null;
}

/** Which devices this route's caller may put in, or take out of, a DR group. */
function mayUseDevice(c: Context): (device: DrNamedDevice) => boolean {
  const restriction = siteRestriction(c);
  return (device) => !restriction || canAccessSite(restriction, device.siteId);
}

/**
 * Authorize the devices a caller is asking to STORE on a DR group: its
 * recovered devices and its rebuild host (services/drGroupDevices.ts).
 *
 * Org axis: DR group commands are dispatched under withSystemDbAccessContext
 * (RLS off), so a foreign-org device id slipping into devices[] would let a
 * destructive restore command target another tenant's device.
 *
 * Site axis: `devices:write` is a role permission orthogonal to allowedSiteIds,
 * so a site-restricted technician normally holds it; without this check they
 * could point a recovery group at another site's machines.
 */
function authorizeProposedDevices(
  c: Context,
  group: DrGroupDeviceFields,
  orgId: string,
): Promise<DrGroupDeviceDenial | null> {
  return proposedDrGroupDevicesDenial(group, orgId, mayUseDevice(c));
}

/**
 * Authorize the membership a group ALREADY holds, before replacing or removing it.
 *
 * Validating only the submitted array is bypassable: a site-restricted caller
 * can PATCH devices:[theirOwnDevice] over a stored [theirOwnDevice,
 * otherSiteDevice] and silently drop the out-of-site device from the recovery
 * plan without ever naming it — degrading DR for a site they cannot see. So
 * every mutation that replaces or removes stored membership is authorized
 * against what is already there.
 *
 * The stored rebuild host counts too: a group is written by a caller who may
 * use every device it names.
 *
 * Costs an unrestricted caller nothing: it returns before issuing any query.
 */
async function authorizeStoredDevices(
  c: Context,
  groups: readonly DrGroupDeviceFields[],
  orgId: string,
): Promise<DrGroupDeviceDenial | null> {
  if (!siteRestriction(c)) return null;
  return storedDrGroupDevicesDenial(groups, orgId, mayUseDevice(c));
}

/**
 * Authorize every device a plan recovers. Plan status gates execution, archival
 * disables recovery outright and an abort halts it, so those are control-plane
 * actions over every site the plan touches — not just the caller's own. The
 * rebuild host is not one of those sites: none of these actions starts work on
 * it. An abort cancels the run's own rebuilds that have not begun there, as
 * whoever manages the recovered device can cancel its recovery.
 */
async function authorizePlanRecoveredDevices(
  c: Context,
  planId: string,
  orgId: string,
): Promise<DrGroupDeviceDenial | null> {
  if (!siteRestriction(c)) return null;

  const groups = await db
    .select({ devices: drPlanGroups.devices })
    .from(drPlanGroups)
    .where(and(eq(drPlanGroups.planId, planId), eq(drPlanGroups.orgId, orgId)));

  return authorizeStoredDevices(c, groups, orgId);
}

/**
 * The response for a plan write that did not land. Every plan and group write
 * goes through services/drPlanWrites.ts (plan row lock, refusal while an
 * execution is pending or running, plan revision moved with the write).
 */
function planWriteRefusal(c: Context, result: Exclude<DrPlanWriteResult<unknown>, { status: 'written' }>) {
  switch (result.status) {
    case 'execution_in_progress':
      return c.json({
        error: 'A DR execution of this plan is pending or running. Wait for it to finish, or abort it, before changing the plan.',
        code: DR_PLAN_EXECUTION_IN_PROGRESS,
      }, 409);
    case 'group_not_found':
      return c.json({ error: 'Group not found' }, 404);
    case 'plan_not_found':
      return c.json({ error: 'Plan not found' }, 404);
    case 'invalid_dependency':
      return c.json({
        error: DEPENDS_ON_GROUP_DENIED,
        code: 'invalid_group_dependency',
      }, 400);
    case 'dependency_runs_later':
      return c.json({
        error: DEPENDENCY_RUNS_LATER_MESSAGE,
        code: 'group_dependency_runs_later',
      }, 400);
    case 'group_has_dependents':
      return c.json({
        error: GROUP_HAS_DEPENDENTS_MESSAGE,
        code: 'dr_plan_group_has_dependents',
      }, 409);
    // Same status and code as execution start refusing the plan.
    case 'step_type_unavailable':
      return c.json({ error: DR_STEP_TYPE_UNAVAILABLE, code: DR_STEP_TYPE_UNAVAILABLE }, 400);
  }
}

function resolveOrgId(
  auth: {
    orgId?: string | null;
    scope: string;
    accessibleOrgIds?: string[] | null;
    canAccessOrg?: (orgId: string) => boolean;
  },
  requestedOrgId?: string | null
): string | null {
  if (requestedOrgId) {
    if (auth.canAccessOrg && !auth.canAccessOrg(requestedOrgId)) return null;
    if (
      !auth.canAccessOrg &&
      Array.isArray(auth.accessibleOrgIds) &&
      !auth.accessibleOrgIds.includes(requestedOrgId)
    ) {
      return null;
    }
    return requestedOrgId;
  }
  if (auth.orgId) return auth.orgId;
  if (auth.scope === 'partner' && Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.length === 1) {
    return auth.accessibleOrgIds[0] ?? null;
  }
  return null;
}

// ── Plans CRUD ───────────────────────────────────────────────────────────────

drRoutes.post(
  '/plans',
  requireDrWrite,
  requireMfa(),
  zValidator('json', drPlanCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { groups = [], ...plan } = c.req.valid('json');
    // Each group is judged whole, exactly as when it is added on its own.
    for (const group of groups) {
      const denial = await authorizeProposedDevices(c, group, orgId);
      if (denial) return denyDeviceScope(c, denial);
    }

    const result = await createDrPlan({ orgId, createdBy: auth.user?.id ?? null, plan, groups });
    if (result.status !== 'written') return planWriteRefusal(c, result);
    const { plan: row, groups: createdGroups } = result.row;

    writeRouteAudit(c, {
      orgId,
      action: 'dr.plan.create',
      resourceType: 'dr_plan',
      resourceId: row.id,
      resourceName: row.name,
      details: { groupCount: createdGroups.length },
    });

    const view = await drAnswerView({ groups: createdGroups }, auth, readSiteGrant(c));
    return c.json({ data: { ...row, groups: view.groups } }, 201);
  }
);

drRoutes.get('/plans', requireDrRead, async (c) => {
  const auth = c.get('auth');
  const orgId = resolveOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required' }, 400);

  const rows = await db
    .select()
    .from(drPlans)
    .where(eq(drPlans.orgId, orgId))
    .orderBy(desc(drPlans.createdAt));

  const permissions = c.get('permissions') as UserPermissions | undefined;
  return c.json({ data: await filterReadableDrPlans(rows, auth, orgId, permissions?.allowedSiteIds) });
});

drRoutes.get(
  '/plans/:id',
  requireDrRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id } = c.req.valid('param');
    const [plan] = await db
      .select()
      .from(drPlans)
      .where(and(eq(drPlans.id, id), eq(drPlans.orgId, orgId)))
      .limit(1);

    if (!plan) return c.json({ error: 'Plan not found' }, 404);

    const groups = await db
      .select()
      .from(drPlanGroups)
      .where(eq(drPlanGroups.planId, id))
      .orderBy(asc(drPlanGroups.sequence));

    const permissions = c.get('permissions') as UserPermissions | undefined;
    if (!await drGroupsReadable(groups, auth, orgId, permissions?.allowedSiteIds)) {
      return c.json({ error: 'Plan not found' }, 404);
    }

    const view = await drAnswerView({ groups }, auth, readSiteGrant(c));
    return c.json({ data: { ...plan, groups: view.groups } });
  }
);

drRoutes.patch(
  '/plans/:id',
  requireDrWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', drPlanUpdateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    const [existing] = await db
      .select()
      .from(drPlans)
      .where(and(eq(drPlans.id, id), eq(drPlans.orgId, orgId)))
      .limit(1);

    if (!existing) return c.json({ error: 'Plan not found' }, 404);

    const planDenial = await authorizePlanRecoveredDevices(c, id, orgId);
    if (planDenial) return denyDeviceScope(c, planDenial);

    const changes: DrPlanChanges = {};
    if (payload.name !== undefined) changes.name = payload.name;
    if (payload.description !== undefined) changes.description = payload.description;
    if (payload.status !== undefined) changes.status = payload.status;
    if (payload.rpoTargetMinutes !== undefined) changes.rpoTargetMinutes = payload.rpoTargetMinutes;
    if (payload.rtoTargetMinutes !== undefined) changes.rtoTargetMinutes = payload.rtoTargetMinutes;

    const result = await updateDrPlan({ planId: id, orgId, changes });
    if (result.status !== 'written') return planWriteRefusal(c, result);
    const updated = result.row;

    writeRouteAudit(c, {
      orgId,
      action: 'dr.plan.update',
      resourceType: 'dr_plan',
      resourceId: id,
      details: payload,
    });

    return c.json({ data: updated });
  }
);

drRoutes.delete(
  '/plans/:id',
  requireDrWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id } = c.req.valid('param');
    const [existing] = await db
      .select()
      .from(drPlans)
      .where(and(eq(drPlans.id, id), eq(drPlans.orgId, orgId)))
      .limit(1);

    if (!existing) return c.json({ error: 'Plan not found' }, 404);

    const planDenial = await authorizePlanRecoveredDevices(c, id, orgId);
    if (planDenial) return denyDeviceScope(c, planDenial);

    // Archive instead of hard delete
    const result = await updateDrPlan({ planId: id, orgId, changes: { status: 'archived' } });
    if (result.status !== 'written') return planWriteRefusal(c, result);
    const updated = result.row;

    writeRouteAudit(c, {
      orgId,
      action: 'dr.plan.archive',
      resourceType: 'dr_plan',
      resourceId: id,
    });

    return c.json({ data: updated });
  }
);

// ── Groups ───────────────────────────────────────────────────────────────────

drRoutes.post(
  '/plans/:id/groups',
  requireDrWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', drGroupCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id: planId } = c.req.valid('param');

    // Verify plan exists and belongs to org
    const [plan] = await db
      .select()
      .from(drPlans)
      .where(and(eq(drPlans.id, planId), eq(drPlans.orgId, orgId)))
      .limit(1);

    if (!plan) return c.json({ error: 'Plan not found' }, 404);

    const payload = c.req.valid('json');
    const denial = await authorizeProposedDevices(c, payload, orgId);
    if (denial) return denyDeviceScope(c, denial);

    const result = await addDrPlanGroup({
      planId,
      orgId,
      values: {
        name: payload.name,
        sequence: payload.sequence ?? 0,
        dependsOnGroupId: payload.dependsOnGroupId ?? null,
        devices: payload.devices ?? [],
        restoreConfig: payload.restoreConfig ?? {},
        estimatedDurationMinutes: payload.estimatedDurationMinutes ?? null,
      },
    });
    if (result.status !== 'written') return planWriteRefusal(c, result);

    const view = await drAnswerView({ groups: [result.row] }, auth, readSiteGrant(c));
    return c.json({ data: view.groups[0] }, 201);
  }
);

drRoutes.patch(
  '/plans/:id/groups/:gid',
  requireDrWrite,
  requireMfa(),
  zValidator('param', groupParamSchema),
  zValidator('json', drGroupUpdateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id: planId, gid } = c.req.valid('param');
    const payload = c.req.valid('json');

    const [existing] = await db
      .select()
      .from(drPlanGroups)
      .where(
        and(
          eq(drPlanGroups.id, gid),
          eq(drPlanGroups.planId, planId),
          eq(drPlanGroups.orgId, orgId)
        )
      )
      .limit(1);

    if (!existing) return c.json({ error: 'Group not found' }, 404);

    // Authorize what the group already holds BEFORE what the caller proposes:
    // a replace that merely omits an out-of-site device never names it.
    const storedDenial = await authorizeStoredDevices(c, [existing], orgId);
    if (storedDenial) return denyDeviceScope(c, storedDenial);

    const denial = await authorizeProposedDevices(c, payload, orgId);
    if (denial) return denyDeviceScope(c, denial);

    const changes: DrPlanGroupChanges = {};
    if (payload.name !== undefined) changes.name = payload.name;
    if (payload.sequence !== undefined) changes.sequence = payload.sequence;
    if (payload.dependsOnGroupId !== undefined) changes.dependsOnGroupId = payload.dependsOnGroupId;
    if (payload.devices !== undefined) changes.devices = payload.devices;
    if (payload.restoreConfig !== undefined) changes.restoreConfig = payload.restoreConfig;
    if (payload.estimatedDurationMinutes !== undefined) changes.estimatedDurationMinutes = payload.estimatedDurationMinutes;

    const result = await updateDrPlanGroup({ planId, orgId, groupId: gid, changes });
    if (result.status !== 'written') return planWriteRefusal(c, result);

    const view = await drAnswerView({ groups: [result.row] }, auth, readSiteGrant(c));
    return c.json({ data: view.groups[0] });
  }
);

drRoutes.delete(
  '/plans/:id/groups/:gid',
  requireDrWrite,
  requireMfa(),
  zValidator('param', groupParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id: planId, gid } = c.req.valid('param');

    const [existing] = await db
      .select({ id: drPlanGroups.id, devices: drPlanGroups.devices, restoreConfig: drPlanGroups.restoreConfig })
      .from(drPlanGroups)
      .where(
        and(
          eq(drPlanGroups.id, gid),
          eq(drPlanGroups.planId, planId),
          eq(drPlanGroups.orgId, orgId)
        )
      )
      .limit(1);

    if (!existing) return c.json({ error: 'Group not found' }, 404);

    const storedDenial = await authorizeStoredDevices(c, [existing], orgId);
    if (storedDenial) return denyDeviceScope(c, storedDenial);

    const result = await deleteDrPlanGroup({ planId, orgId, groupId: gid });
    if (result.status !== 'written') return planWriteRefusal(c, result);

    return c.json({ success: true });
  }
);

// ── Executions ───────────────────────────────────────────────────────────────

drRoutes.post(
  '/plans/:id/execute',
  requireDrExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', drExecutionTriggerSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id: planId } = c.req.valid('param');
    const { executionType, updatedAt } = c.req.valid('json');

    const [plan] = await db
      .select()
      .from(drPlans)
      .where(and(eq(drPlans.id, planId), eq(drPlans.orgId, orgId)))
      .limit(1);

    if (!plan) return c.json({ error: 'Plan not found' }, 404);

    if (plan.status === 'archived') {
      return c.json({ error: 'Cannot execute an archived plan' }, 400);
    }

    // W05b: a BARE_METAL_REBUILD step creates bare-metal recoveries, which is
    // the same act as POST /bmr/recoveries — so it carries the same bar
    // (backup:write) on top of devices:execute + MFA.
    const groupsForGate = await db
      .select({ restoreConfig: drPlanGroups.restoreConfig })
      .from(drPlanGroups)
      .where(and(eq(drPlanGroups.planId, planId), eq(drPlanGroups.orgId, orgId)));
    if (groupsForGate.some((group) => isBareMetalRebuildConfig(group.restoreConfig))) {
      const perms = c.get('permissions') as UserPermissions | undefined;
      if (!perms || !hasPermission(perms, PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action)) {
        return c.json({ error: 'backup_write_required' }, 403);
      }
    }

    // createDrExecutionAndEnqueue authorizes every group device against the
    // caller's site grant before an execution row exists, so a denial here is an
    // expected outcome — not a fault. Uncaught it would reach the global handler
    // and render as a 500 plus a Sentry event (#3653).
    let execution;
    try {
      execution = await createDrExecutionAndEnqueue({
        planId,
        orgId,
        executionType,
        initiatedBy: auth.user?.id ?? null,
        auth,
        expectedUpdatedAt: updatedAt,
        // The same bar, checked against the definition the execution actually
        // captured under the plan lock (the check above read the plan earlier).
        validateDefinition: (groups) => {
          if (groups.some((group) => isBareMetalRebuildConfig(group.restoreConfig))) {
            const perms = c.get('permissions') as UserPermissions | undefined;
            if (!perms || !hasPermission(perms, PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action)) {
              throw new DrPlanDefinitionError('backup_write_required');
            }
          }
        },
      });
    } catch (error) {
      const failure = classifyDrExecutionAuthorizationError(error);
      if (!failure) throw error;
      const { status, code, ...detail } = failure;
      return c.json({ error: code, ...detail }, status);
    }

    if (!execution) return c.json({ error: 'Failed to create execution' }, 500);

    writeRouteAudit(c, {
      orgId,
      action: 'dr.execution.start',
      resourceType: 'dr_execution',
      resourceId: execution.id,
      details: { planId, executionType },
    });

    const view = await drAnswerView({ executions: [execution] }, auth, readSiteGrant(c));
    return c.json({ data: view.executions[0] }, 201);
  }
);

drRoutes.get(
  '/executions',
  requireDrRead,
  zValidator('query', drExecutionsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const query = c.req.valid('query');
    const conditions = [eq(drExecutions.orgId, orgId)];

    if (query.planId) {
      conditions.push(eq(drExecutions.planId, query.planId));
    }
    if (query.status) {
      conditions.push(eq(drExecutions.status, query.status));
    }

    const limit = query.limit ?? 100;
    const start = query.cursor === undefined ? undefined : decodeDrExecutionCursor(query.cursor);
    if (start === null) return c.json({ error: 'Invalid cursor' }, 400);
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const allowedSiteIds = permissions?.allowedSiteIds;
    const answer = async (rows: Array<typeof drExecutions.$inferSelect>, stoppedAt?: DrReadCursor | null) => {
      const { data, page } = drExecutionPage(rows, limit, stoppedAt);
      return c.json({ data: (await drAnswerView({ executions: data }, auth, allowedSiteIds)).executions, page });
    };

    const siteCeiling = drReadSiteCeiling(auth, allowedSiteIds);
    if (siteCeiling?.length === 0) return answer([]);

    // One row past the page says whether there are more.
    const load = (cursor: DrReadCursor | undefined, pageSize: number) => {
      const pageConditions = [...conditions];
      if (cursor) pageConditions.push(drExecutionsAfter(cursor, orgId));
      return db.select().from(drExecutions).where(and(...pageConditions))
        .orderBy(desc(drExecutions.createdAt), desc(drExecutions.id)).limit(pageSize);
    };
    if (siteCeiling === null) return answer(await load(start, limit + 1));

    const { rows, stoppedAt } = await scanReadableDrRows({
      limit: limit + 1,
      load: (cursor, pageSize) => load(cursor ?? start, pageSize),
      filter: (candidates) => filterReadableDrExecutions(candidates, auth, orgId, allowedSiteIds),
    });
    return answer(rows, stoppedAt);
  }
);

drRoutes.get(
  '/executions/:id',
  requireDrRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id } = c.req.valid('param');
    const [execution] = await db
      .select()
      .from(drExecutions)
      .where(and(eq(drExecutions.id, id), eq(drExecutions.orgId, orgId)))
      .limit(1);

    if (!execution) return c.json({ error: 'Execution not found' }, 404);

    const [plan] = await db
      .select()
      .from(drPlans)
      .where(eq(drPlans.id, execution.planId))
      .limit(1);

    // The groups this execution was started with. The plan may have changed
    // since, so its groups of today are never shown as part of the run.
    const recordedGroups = recordedDrExecutionGroups(execution.results);

    const permissions = c.get('permissions') as UserPermissions | undefined;
    const [visible] = await filterReadableDrExecutions(
      [{ ...execution, planId: execution.planId, results: execution.results }],
      auth,
      orgId,
      permissions?.allowedSiteIds,
    );
    const recordedRefs = (recordedGroups ?? []).map((group) => ({ planId: execution.planId, devices: group.devices }));
    if (!visible || !await drGroupsReadable(recordedRefs, auth, orgId, permissions?.allowedSiteIds)) {
      return c.json({ error: 'Execution not found' }, 404);
    }

    const view = await drAnswerView({ executions: [execution] }, auth, readSiteGrant(c));
    return c.json({
      data: {
        ...view.executions[0],
        plan: plan ?? null,
        groups: recordedGroups ?? [],
        groupsRecorded: recordedGroups !== null,
      },
    });
  }
);

drRoutes.post(
  '/executions/:id/abort',
  requireDrExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required' }, 400);

    const { id } = c.req.valid('param');
    const [execution] = await db
      .select()
      .from(drExecutions)
      .where(and(eq(drExecutions.id, id), eq(drExecutions.orgId, orgId)))
      .limit(1);

    if (!execution) return c.json({ error: 'Execution not found' }, 404);

    if (execution.status === 'completed' || execution.status === 'aborted') {
      return c.json({ error: `Cannot abort execution in ${execution.status} state` }, 400);
    }

    // Aborting halts recovery for every site the plan touches, so a caller who
    // cannot reach all of them must not be able to stop it.
    const abortDenial = await authorizePlanRecoveredDevices(c, execution.planId, orgId);
    if (abortDenial) return denyDeviceScope(c, abortDenial);
    // The plan may have changed since: the run's own devices count too, as for opening it.
    const [visible] = await filterReadableDrExecutions([execution], auth, orgId, readSiteGrant(c));
    if (!visible) return c.json({ error: 'Execution not found' }, 404);

    const [updated] = await db
      .update(drExecutions)
      .set({ status: 'aborted', completedAt: new Date() })
      .where(and(eq(drExecutions.id, id), eq(drExecutions.orgId, orgId), notInArray(drExecutions.status, ['completed', 'aborted'])))
      .returning();
    if (!updated) {
      // It ended between the read above and this write.
      const [current] = await db.select({ status: drExecutions.status }).from(drExecutions)
        .where(and(eq(drExecutions.id, id), eq(drExecutions.orgId, orgId))).limit(1);
      if (!current) return c.json({ error: 'Execution not found' }, 404);
      return c.json({ error: `Cannot abort execution in ${current.status} state` }, 400);
    }
    await cancelWaitingDrWork(updated, auth.user.id);

    writeRouteAudit(c, {
      orgId,
      action: 'dr.execution.abort',
      resourceType: 'dr_execution',
      resourceId: id,
    });

    const view = await drAnswerView({ executions: [updated] }, auth, readSiteGrant(c));
    return c.json({ data: view.executions[0] });
  }
);
