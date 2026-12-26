import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from '../services/deviceGroupOwnership';
import { Hono, type Context, type Next } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { withFilterBounds } from '@breeze/shared';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deployments, deploymentDevices, devices } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import {
  initializeDeployment,
  getDeploymentProgress,
  pauseDeployment,
  resumeDeployment,
  cancelDeployment,
  incrementRetryCount
} from '../services/deploymentEngine';
import { writeRouteAudit } from '../services/auditEvents';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';
import {
  assertOwnTargetDevices,
  BrokenTargetGroupsError,
  checkedTargetConfig,
  checkTargetGroups,
  createDraftDeployment,
  ForeignTargetDeviceIdsError,
  foreignTargetDeviceRefusal,
  InvalidTargetFilterError,
  MAX_TARGET_DEVICE_IDS
} from '../services/deploymentWrites';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';

export const deploymentRoutes = new Hono();
const requireDeploymentRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireDeploymentWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);
const requireDeploymentExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

// ============================================
// Types
// ============================================

type DeploymentResponse = {
  id: string;
  orgId: string;
  name: string;
  type: string;
  payload: unknown;
  targetType: string;
  targetConfig: unknown;
  schedule: unknown;
  rolloutConfig: unknown;
  status: string;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

type DeploymentDeviceResponse = {
  id: string;
  deploymentId: string;
  deviceId: string;
  deviceHostname: string | null;
  deviceDisplayName: string | null;
  batchNumber: number | null;
  status: string;
  retryCount: number;
  maxRetries: number;
  startedAt: string | null;
  completedAt: string | null;
  result: unknown;
};

// ============================================
// Validation Schemas
// ============================================

const listDeploymentsQuerySchema = z.object({
  status: z.enum(['draft', 'pending', 'downloading', 'installing', 'completed', 'failed', 'cancelled', 'rollback']).optional(),
  type: z.string().optional(),
  // One organization of those the caller may read (the switcher in the header).
  orgId: z.string().guid().optional(),
  // `status` adds `byStatus`: how many of the whole filtered set have each status.
  counts: z.enum(['status']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

const rolloutConfigSchema = z.object({
  type: z.enum(['immediate', 'staggered']),
  staggered: z.object({
    batchSize: z.union([z.number().int().min(1), z.string()]),
    batchDelayMinutes: z.number().int().min(0),
    pauseOnFailureCount: z.number().int().min(1).optional(),
    pauseOnFailurePercent: z.number().min(0).max(100).optional()
  }).optional(),
  respectMaintenanceWindows: z.boolean().default(false),
  retryConfig: z.object({
    maxRetries: z.number().int().min(0).max(10).default(3),
    backoffMinutes: z.array(z.number().int().min(1)).default([5, 15, 60])
  }).optional()
});

const targetConfigSchema = z.object({
  type: z.enum(['devices', 'groups', 'filter', 'all']),
  // Bounded because the list feeds an `inArray` when the draft is created or
  // updated, and an unbounded array would build an unbounded SQL statement.
  deviceIds: z.array(z.string().guid()).max(MAX_TARGET_DEVICE_IDS).optional(),
  groupIds: z.array(z.string().guid()).optional(),
  // Within the filter limits (MAX_FILTER_CONDITIONS, MAX_FILTER_DEPTH).
  filter: withFilterBounds(z.any()).optional()
});

const scheduleSchema = z.object({
  type: z.enum(['immediate', 'scheduled', 'maintenance_window']),
  scheduledAt: z.string().datetime().optional(),
  maintenanceWindowId: z.string().guid().optional()
}).optional();

const createDeploymentSchema = z.object({
  orgId: z.string().guid().optional(),
  name: z.string().min(1).max(200),
  type: z.string().min(1).max(50),
  payload: z.record(z.string(), z.unknown()),
  targetType: z.enum(['devices', 'groups', 'filter', 'all']),
  targetConfig: targetConfigSchema,
  schedule: scheduleSchema,
  rolloutConfig: rolloutConfigSchema
});

const updateDeploymentSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  type: z.string().min(1).max(50).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  targetType: z.enum(['devices', 'groups', 'filter', 'all']).optional(),
  targetConfig: targetConfigSchema.optional(),
  schedule: scheduleSchema,
  rolloutConfig: rolloutConfigSchema.optional()
});

const idParamSchema = z.object({
  id: z.string().guid()
});

const deviceRetryParamSchema = z.object({
  id: z.string().guid(),
  deviceId: z.string().guid()
});

const listDevicesQuerySchema = z.object({
  status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']).optional(),
  batchNumber: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

// ============================================
// Middleware
// ============================================

deploymentRoutes.use('*', authMiddleware);

/**
 * Creating, editing, deleting, initializing or driving a deployment changes
 * an organization-wide object (see services/deploymentWrites.ts). Callers with
 * a site or exact-device ceiling are refused before the deployment is read.
 * The per-device retry route keeps its own device/site check instead.
 */
const requireUnrestrictedDeploymentAccess = async (c: Context, next: Next) => {
  if (!canMutateOrgWideGovernance(c.get('auth'))) {
    return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
  }
  return next();
};

// ============================================
// Helper Functions
// ============================================

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
): Promise<boolean> {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  return true; // system scope
}

async function getOrgIdsForAuth(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds'>
): Promise<string[] | null> {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return null;
    return [auth.orgId];
  }

  if (auth.scope === 'partner') {
    return auth.accessibleOrgIds ?? [];
  }

  return null; // system scope - no restriction
}

async function getDeploymentWithAccess(
  deploymentId: string,
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  const [deployment] = await db
    .select()
    .from(deployments)
    .where(eq(deployments.id, deploymentId))
    .limit(1);

  if (!deployment) {
    return null;
  }

  const hasAccess = await ensureOrgAccess(deployment.orgId, auth);
  if (!hasAccess) {
    return null;
  }

  return deployment;
}

/**
 * The deployments a site-restricted caller must NOT reach, out of `deploymentIds`.
 *
 * Deployments carry no `site_id`; they are site-attributable only through their
 * member devices, exactly as `GET /:id/devices` and the retry action already
 * treat them. A deployment that includes ANY device outside the caller's sites
 * is denied whole — its name, target config and progress counts aggregate over
 * every member — and a deployment with NO member rows is unattributable and
 * denied too (an unattributable resource is denied to a restricted caller).
 *
 * One batched query for any number of deployments, so the list never degenerates
 * into an N+1. Mirrors `deniedDeploymentIds` in services/aiToolsFleet.ts, which
 * is the AI-tool twin of these routes.
 */
async function deniedDeploymentIdsForSiteScope(
  deploymentIds: string[],
  perms: UserPermissions,
): Promise<Set<string>> {
  const denied = new Set<string>();
  if (deploymentIds.length === 0) return denied;

  const members = await db
    .select({
      deploymentId: deploymentDevices.deploymentId,
      siteId: devices.siteId
    })
    .from(deploymentDevices)
    .leftJoin(devices, eq(deploymentDevices.deviceId, devices.id))
    .where(inArray(deploymentDevices.deploymentId, deploymentIds));

  const seen = new Set<string>();
  for (const member of members) {
    seen.add(member.deploymentId);
    if (typeof member.siteId !== 'string' || !canAccessSite(perms, member.siteId)) {
      denied.add(member.deploymentId);
    }
  }
  for (const id of deploymentIds) {
    if (!seen.has(id)) denied.add(id);
  }
  return denied;
}

function mapDeploymentRow(deployment: typeof deployments.$inferSelect): DeploymentResponse {
  return {
    id: deployment.id,
    orgId: deployment.orgId,
    name: deployment.name,
    type: deployment.type,
    payload: deployment.payload,
    targetType: deployment.targetType,
    targetConfig: deployment.targetConfig,
    schedule: deployment.schedule,
    rolloutConfig: deployment.rolloutConfig,
    status: deployment.status,
    createdBy: deployment.createdBy,
    createdAt: deployment.createdAt.toISOString(),
    startedAt: deployment.startedAt?.toISOString() ?? null,
    completedAt: deployment.completedAt?.toISOString() ?? null
  };
}

// ============================================
// Routes
// ============================================

// GET / - List deployments (paginated, filterable by status, type)
deploymentRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireDeploymentRead,
  zValidator('query', listDeploymentsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const withCounts = (byStatus: Record<string, number>) => (query.counts ? { byStatus } : {});

    const orgIds = await getOrgIdsForAuth(auth);
    if (auth.scope !== 'system' && (!orgIds || orgIds.length === 0)) {
      return c.json({ data: [], total: 0, limit: query.limit, offset: query.offset, ...withCounts({}) });
    }
    if (query.orgId && !(await ensureOrgAccess(query.orgId, auth))) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }

    const conditions = [] as ReturnType<typeof eq>[];
    if (orgIds) {
      conditions.push(inArray(deployments.orgId, orgIds));
    }
    if (query.orgId) {
      conditions.push(eq(deployments.orgId, query.orgId));
    }
    if (query.status) {
      conditions.push(eq(deployments.status, query.status));
    }
    if (query.type) {
      conditions.push(eq(deployments.type, query.type));
    }

    const whereCondition = conditions.length ? and(...conditions) : undefined;

    // Site axis (app-layer only — RLS does NOT defend it). This list filtered on
    // org alone while the per-deployment device list and the retry action both
    // carried the axis, so a site-restricted tech read every deployment in the
    // org by name, type, target config and status. Visibility depends on the
    // member devices, which no index on `deployments` can express, so — like the
    // narrowed branch of `GET /analytics/sla` — scan the org's set, apply the
    // gate, then paginate in memory so the total stays honest.
    const listPerms = c.get('permissions') as UserPermissions | undefined;
    if (listPerms?.allowedSiteIds) {
      if (listPerms.allowedSiteIds.length === 0) {
        return c.json({ data: [], total: 0, limit: query.limit, offset: query.offset, ...withCounts({}) });
      }
      const allRows = await db
        .select()
        .from(deployments)
        .where(whereCondition)
        .orderBy(desc(deployments.createdAt), desc(deployments.id));
      const denied = await deniedDeploymentIdsForSiteScope(allRows.map((row) => row.id), listPerms);
      const visible = allRows.filter((row) => !denied.has(row.id));
      const byStatus: Record<string, number> = {};
      for (const row of visible) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      return c.json({
        data: visible.slice(query.offset, query.offset + query.limit).map(mapDeploymentRow),
        total: visible.length,
        limit: query.limit,
        offset: query.offset,
        ...withCounts(byStatus)
      });
    }

    // Get total count
    const [countResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(deployments)
      .where(whereCondition);

    const total = Number(countResult?.count ?? 0);

    // Get paginated results
    const results = await db
      .select()
      .from(deployments)
      .where(whereCondition)
      .orderBy(desc(deployments.createdAt), desc(deployments.id))
      .limit(query.limit)
      .offset(query.offset);

    const data = results.map(mapDeploymentRow);
    const statusRows = query.counts
      ? await db
          .select({ status: deployments.status, count: sql<number>`count(*)` })
          .from(deployments)
          .where(whereCondition)
          .groupBy(deployments.status)
      : [];
    const byStatus = Object.fromEntries(statusRows.map((row) => [row.status, Number(row.count)]));

    return c.json({ data, total, limit: query.limit, offset: query.offset, ...withCounts(byStatus) });
  }
);

// POST / - Create a new deployment (starts in 'draft' status)
deploymentRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentWrite,
  requireMfa(),
  zValidator('json', createDeploymentSchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');
    const partnerGroupIds = await findPartnerOwnedGroupIds(payload.targetConfig?.groupIds ?? []);
    if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

    let orgId = payload.orgId;
    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      orgId = auth.orgId;
    } else if (auth.scope === 'partner') {
      if (!orgId) {
        const singleOrg = auth.accessibleOrgIds?.[0];
        if (auth.accessibleOrgIds?.length === 1 && singleOrg) {
          orgId = singleOrg;
        } else {
          return c.json({ error: 'orgId is required when partner has multiple organizations' }, 400);
        }
      }
      const hasAccess = await ensureOrgAccess(orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system' && !orgId) {
      return c.json({ error: 'orgId is required' }, 400);
    }

    // The target-ownership check lives in the shared writer
    // (services/deploymentWrites.ts), so POST, PUT and the AI tool all agree:
    // a foreign or non-existent device id is refused before the draft is
    // persisted. It surfaces here as a 400 with a code, matching the
    // partner-group refusal above — nothing about the caller's entitlements
    // is in question, only the ids they listed.
    let created: Awaited<ReturnType<typeof createDraftDeployment>>;
    try {
      created = await createDraftDeployment(auth, {
        orgId: orgId!,
        name: payload.name,
        type: payload.type,
        payload: payload.payload,
        targetType: payload.targetType,
        targetConfig: payload.targetConfig,
        schedule: payload.schedule ?? null,
        rolloutConfig: payload.rolloutConfig,
        createdBy: auth.user.id
      });
    } catch (err) {
      if (err instanceof ForeignTargetDeviceIdsError) {
        return c.json(foreignTargetDeviceRefusal(err.deviceIds), 400);
      }
      if (err instanceof InvalidTargetFilterError) {
        return c.json(err.body, 400);
      }
      // A target group whose definition is broken never selects a device.
      if (err instanceof BrokenTargetGroupsError) {
        return c.json(err.body, 400);
      }
      throw err;
    }

    const { deployment, warnings } = created;
    if (!deployment) {
      return c.json({ error: 'Failed to create deployment' }, 500);
    }

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.create',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name,
      details: {
        type: deployment.type,
        targetType: deployment.targetType
      }
    });

    return c.json({ data: mapDeploymentRow(deployment), ...(warnings.length > 0 ? { warnings } : {}) }, 201);
  }
);

// GET /:id - Get deployment by ID with progress
deploymentRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireDeploymentRead,
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    // Same site gate as the list: the row and its progress counts aggregate over
    // every member device, so they are not the caller's to read unless every
    // member is within their sites. 404 (not 403) keeps existence undisclosed.
    const detailPerms = c.get('permissions') as UserPermissions | undefined;
    if (detailPerms?.allowedSiteIds) {
      const denied = await deniedDeploymentIdsForSiteScope([deployment.id], detailPerms);
      if (denied.has(deployment.id)) {
        return c.json({ error: 'Deployment not found' }, 404);
      }
    }

    // Get progress if deployment has been initialized
    let progress = null;
    if (deployment.status !== 'draft') {
      try {
        progress = await getDeploymentProgress(id);
      } catch {
        // Deployment may not have devices yet
      }
    }

    return c.json({
      data: {
        ...mapDeploymentRow(deployment),
        progress
      }
    });
  }
);

// PUT /:id - Update deployment (only if in draft status)
deploymentRoutes.put(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', updateDeploymentSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');
    const partnerGroupIds = await findPartnerOwnedGroupIds(payload.targetConfig?.groupIds ?? []);
    if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    if (deployment.status !== 'draft') {
      return c.json({ error: 'Only deployments in draft status can be updated' }, 400);
    }

    // A filter target is checked as sent and stored in the form the check
    // returns; one sent back unchanged against the stored target is stored as
    // sent (#14387).
    let targetConfig = payload.targetConfig;
    try {
      targetConfig = checkedTargetConfig(targetConfig, { stored: deployment.targetConfig });
    } catch (err) {
      if (err instanceof InvalidTargetFilterError) return c.json(err.body, 400);
      throw err;
    }

    const updates: Record<string, unknown> = {};
    if (payload.name !== undefined) updates.name = payload.name;
    if (payload.type !== undefined) updates.type = payload.type;
    if (payload.payload !== undefined) updates.payload = payload.payload;
    if (payload.targetType !== undefined) updates.targetType = payload.targetType;
    if (targetConfig !== undefined) updates.targetConfig = targetConfig;
    if (payload.schedule !== undefined) updates.schedule = payload.schedule;
    if (payload.rolloutConfig !== undefined) updates.rolloutConfig = payload.rolloutConfig;

    if (Object.keys(updates).length === 0) {
      return c.json({ data: mapDeploymentRow(deployment) });
    }

    // PUT replaces `targetConfig` wholesale, so the same ownership check as
    // create applies — the shared writer already covers `POST /deployments`
    // and the AI tool; this is the third write path. The org the ids must
    // belong to is the deployment's, not the caller's choice.
    let warnings: string[] = [];
    if (targetConfig !== undefined) {
      try {
        await assertOwnTargetDevices(deployment.orgId, targetConfig);
        warnings = await checkTargetGroups(deployment.orgId, targetConfig, auth);
      } catch (err) {
        if (err instanceof ForeignTargetDeviceIdsError) {
          return c.json(foreignTargetDeviceRefusal(err.deviceIds), 400);
        }
        if (err instanceof BrokenTargetGroupsError) {
          return c.json(err.body, 400);
        }
        throw err;
      }
    }

    const [updated] = await db
      .update(deployments)
      .set(updates)
      .where(eq(deployments.id, id))
      .returning();

    if (!updated) {
      return c.json({ error: 'Failed to update deployment' }, 500);
    }

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.update',
      resourceType: 'deployment',
      resourceId: updated.id,
      resourceName: updated.name,
      details: {
        changedFields: Object.keys(payload)
      }
    });

    return c.json({ data: mapDeploymentRow(updated), ...(warnings.length > 0 ? { warnings } : {}) });
  }
);

// DELETE /:id - Delete deployment (only if in draft status)
deploymentRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentWrite,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    if (deployment.status !== 'draft') {
      return c.json({ error: 'Only deployments in draft status can be deleted' }, 400);
    }

    // Delete any deployment devices (shouldn't exist in draft, but be safe)
    await db.delete(deploymentDevices).where(eq(deploymentDevices.deploymentId, id));

    // Delete the deployment
    await db.delete(deployments).where(eq(deployments.id, id));

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.delete',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name
    });

    return c.json({ data: mapDeploymentRow(deployment) });
  }
);

// POST /:id/initialize - Initialize deployment (resolve targets, create device records)
deploymentRoutes.post(
  '/:id/initialize',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    if (deployment.status !== 'draft') {
      return c.json({ error: 'Deployment must be in draft status to initialize' }, 400);
    }

    const result = await initializeDeployment(id);

    if (!result.success) {
      return c.json({ error: result.error }, 400);
    }

    // Fetch updated deployment
    const [updated] = await db
      .select()
      .from(deployments)
      .where(eq(deployments.id, id))
      .limit(1);

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.initialize',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name,
      details: {
        deviceCount: result.deviceCount
      }
    });

    return c.json({
      data: {
        ...mapDeploymentRow(updated!),
        deviceCount: result.deviceCount
      }
    });
  }
);

// POST /:id/start - Start deployment execution
deploymentRoutes.post(
  '/:id/start',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    if (deployment.status !== 'pending') {
      return c.json({ error: 'Deployment must be in pending status to start (initialize first)' }, 400);
    }

    // Update status to running
    const [updated] = await db
      .update(deployments)
      .set({
        status: 'downloading', // First phase
        startedAt: new Date()
      })
      .where(eq(deployments.id, id))
      .returning();

    if (!updated) {
      return c.json({ error: 'Failed to start deployment' }, 500);
    }

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.start',
      resourceType: 'deployment',
      resourceId: updated.id,
      resourceName: updated.name
    });

    // Get initial progress
    const progress = await getDeploymentProgress(id);

    return c.json({
      data: {
        ...mapDeploymentRow(updated),
        progress
      }
    });
  }
);

// POST /:id/pause - Pause a running deployment
deploymentRoutes.post(
  '/:id/pause',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    // Check if deployment is in a pausable state
    const pausableStatuses = ['downloading', 'installing'];
    if (!pausableStatuses.includes(deployment.status)) {
      return c.json({ error: 'Deployment is not in a running state' }, 400);
    }

    await pauseDeployment(id);

    // Fetch updated deployment
    const [updated] = await db
      .select()
      .from(deployments)
      .where(eq(deployments.id, id))
      .limit(1);

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.pause',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name
    });

    const progress = await getDeploymentProgress(id);

    return c.json({
      data: {
        ...mapDeploymentRow(updated!),
        progress
      }
    });
  }
);

// POST /:id/resume - Resume a paused deployment
deploymentRoutes.post(
  '/:id/resume',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    // The deploymentEngine uses 'paused' status for pause/resume
    // but the schema has different statuses - need to handle both
    if (deployment.status !== 'pending') {
      return c.json({ error: 'Deployment is not paused' }, 400);
    }

    await resumeDeployment(id);

    // Fetch updated deployment
    const [updated] = await db
      .select()
      .from(deployments)
      .where(eq(deployments.id, id))
      .limit(1);

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.resume',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name
    });

    const progress = await getDeploymentProgress(id);

    return c.json({
      data: {
        ...mapDeploymentRow(updated!),
        progress
      }
    });
  }
);

// POST /:id/cancel - Cancel a deployment
deploymentRoutes.post(
  '/:id/cancel',
  requireScope('organization', 'partner', 'system'),
  requireUnrestrictedDeploymentAccess,
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    // Can cancel from various states (not draft, not already completed/cancelled)
    const nonCancellableStatuses = ['draft', 'completed', 'cancelled'];
    if (nonCancellableStatuses.includes(deployment.status)) {
      return c.json({ error: `Cannot cancel deployment in ${deployment.status} status` }, 400);
    }

    await cancelDeployment(id);

    // Fetch updated deployment
    const [updated] = await db
      .select()
      .from(deployments)
      .where(eq(deployments.id, id))
      .limit(1);

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.cancel',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name
    });

    let progress = null;
    try {
      progress = await getDeploymentProgress(id);
    } catch {
      // May not have devices
    }

    return c.json({
      data: {
        ...mapDeploymentRow(updated!),
        progress
      }
    });
  }
);

// GET /:id/devices - Get deployment devices with their status
deploymentRoutes.get(
  '/:id/devices',
  requireScope('organization', 'partner', 'system'),
  requireDeploymentRead,
  zValidator('param', idParamSchema),
  zValidator('query', listDevicesQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    const conditions: SQL[] = [eq(deploymentDevices.deploymentId, id)];
    if (query.status) {
      conditions.push(eq(deploymentDevices.status, query.status));
    }
    if (query.batchNumber) {
      conditions.push(eq(deploymentDevices.batchNumber, query.batchNumber));
    }
    const userPerms = c.get('permissions') as UserPermissions | undefined;
    if (userPerms?.allowedSiteIds) {
      if (userPerms.allowedSiteIds.length === 0) {
        return c.json({ data: [], total: 0, limit: query.limit, offset: query.offset });
      }
      conditions.push(inArray(devices.siteId, userPerms.allowedSiteIds));
    }

    const whereCondition = and(...conditions);

    // Get total count
    const [countResult] = userPerms?.allowedSiteIds
      ? await db
        .select({ count: sql<number>`count(*)` })
        .from(deploymentDevices)
        .innerJoin(devices, eq(deploymentDevices.deviceId, devices.id))
        .where(whereCondition)
      : await db
        .select({ count: sql<number>`count(*)` })
        .from(deploymentDevices)
        .where(whereCondition);

    const total = Number(countResult?.count ?? 0);

    // Get paginated results with device info
    const results = await db
      .select({
        id: deploymentDevices.id,
        deploymentId: deploymentDevices.deploymentId,
        deviceId: deploymentDevices.deviceId,
        batchNumber: deploymentDevices.batchNumber,
        status: deploymentDevices.status,
        retryCount: deploymentDevices.retryCount,
        maxRetries: deploymentDevices.maxRetries,
        startedAt: deploymentDevices.startedAt,
        completedAt: deploymentDevices.completedAt,
        result: deploymentDevices.result,
        hostname: devices.hostname,
        displayName: devices.displayName
      })
      .from(deploymentDevices)
      .leftJoin(devices, eq(deploymentDevices.deviceId, devices.id))
      .where(whereCondition)
      .orderBy(deploymentDevices.batchNumber, deploymentDevices.status, deploymentDevices.id)
      .limit(query.limit)
      .offset(query.offset);

    const data: DeploymentDeviceResponse[] = results.map((row) => ({
      id: row.id,
      deploymentId: row.deploymentId,
      deviceId: row.deviceId,
      deviceHostname: row.hostname,
      deviceDisplayName: row.displayName,
      batchNumber: row.batchNumber,
      status: row.status,
      retryCount: row.retryCount,
      maxRetries: row.maxRetries,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      result: row.result
    }));

    return c.json({ data, total, limit: query.limit, offset: query.offset });
  }
);

// POST /:id/devices/:deviceId/retry - Retry a failed device
deploymentRoutes.post(
  '/:id/devices/:deviceId/retry',
  requireScope('organization', 'partner', 'system'),
  requireDeploymentExecute,
  requireMfa(),
  zValidator('param', deviceRetryParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id, deviceId } = c.req.valid('param');

    const deployment = await getDeploymentWithAccess(id, auth);
    if (!deployment) {
      return c.json({ error: 'Deployment not found' }, 404);
    }

    // Verify the device is part of this deployment
    const [deploymentDevice] = await db
      .select()
      .from(deploymentDevices)
      .where(
        and(
          eq(deploymentDevices.deploymentId, id),
          eq(deploymentDevices.deviceId, deviceId)
        )
      )
      .limit(1);

    if (!deploymentDevice) {
      return c.json({ error: 'Device not found in this deployment' }, 404);
    }

    // Site-scope gate: `requireDeploymentExecute` populated permissions in
    // context; enforce `allowedSiteIds` so a partner-scope user restricted to
    // a subset of sites cannot retry deployments against devices in other
    // sites within the same org. RLS does not defend the site axis. Mirrors
    // PR #864/#868 (SP2 launch-readiness sweep).
    const userPerms = c.get('permissions') as UserPermissions | undefined;
    if (userPerms?.allowedSiteIds) {
      const [device] = await db
        .select({ siteId: devices.siteId })
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1);
      if (!device || typeof device.siteId !== 'string' || !canAccessSite(userPerms, device.siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }
    }

    if (deploymentDevice.status !== 'failed') {
      return c.json({ error: 'Only failed devices can be retried' }, 400);
    }

    const result = await incrementRetryCount(id, deviceId);

    if (!result.canRetry) {
      return c.json({
        error: 'Maximum retry count exceeded',
        retryCount: result.retryCount,
        maxRetries: deploymentDevice.maxRetries
      }, 400);
    }

    // Fetch updated device record
    const [updated] = await db
      .select({
        id: deploymentDevices.id,
        deploymentId: deploymentDevices.deploymentId,
        deviceId: deploymentDevices.deviceId,
        batchNumber: deploymentDevices.batchNumber,
        status: deploymentDevices.status,
        retryCount: deploymentDevices.retryCount,
        maxRetries: deploymentDevices.maxRetries,
        startedAt: deploymentDevices.startedAt,
        completedAt: deploymentDevices.completedAt,
        result: deploymentDevices.result,
        hostname: devices.hostname,
        displayName: devices.displayName
      })
      .from(deploymentDevices)
      .leftJoin(devices, eq(deploymentDevices.deviceId, devices.id))
      .where(
        and(
          eq(deploymentDevices.deploymentId, id),
          eq(deploymentDevices.deviceId, deviceId)
        )
      )
      .limit(1);

    const response: DeploymentDeviceResponse = {
      id: updated!.id,
      deploymentId: updated!.deploymentId,
      deviceId: updated!.deviceId,
      deviceHostname: updated!.hostname,
      deviceDisplayName: updated!.displayName,
      batchNumber: updated!.batchNumber,
      status: updated!.status,
      retryCount: updated!.retryCount,
      maxRetries: updated!.maxRetries,
      startedAt: updated!.startedAt?.toISOString() ?? null,
      completedAt: updated!.completedAt?.toISOString() ?? null,
      result: updated!.result
    };

    writeRouteAudit(c, {
      orgId: deployment.orgId,
      action: 'deployment.device.retry',
      resourceType: 'deployment',
      resourceId: deployment.id,
      resourceName: deployment.name,
      details: {
        deviceId,
        retryCount: response.retryCount
      }
    });

    return c.json({ data: response });
  }
);
