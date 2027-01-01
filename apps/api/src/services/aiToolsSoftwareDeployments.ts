/**
 * `manage_software_deployments` (full-control W12, #6782): the AI twin of the
 * /software/deployments routes, over the SAME services they call
 * (services/softwareDeploymentOps.ts, …Lifecycle.ts, …Queries.ts).
 *
 *  - `list` / `summary` (t1): org-wide; refused to a session bound to exact
 *    devices (quorum QW7). `get` / `results` (t1): site-filtered as REST; a
 *    device-bound session sees a deployment only when EVERY device in it is in
 *    its allowlist.
 *  - `preview_windows` (t1, permission and MFA of its route): how many of at
 *    most 100 named devices have a maintenance window from a Configuration
 *    Policy, from the service of the route, and which ones have none (#15461).
 *  - `create` (supervised): install one catalog package (a version, or the
 *    item's winget / Homebrew methods) on at most 100 NAMED devices (quorum QW3:
 *    no groups, `all` or `filter`, so the approver sees the exact set). Every
 *    device passes the route's site filter and the exact-device axis. The
 *    version / install-method fingerprint is pinned by the
 *    `manage_software_deployments:create` effect digest (W12-D12), so an
 *    installer edited between approval and release refuses the release.
 *    With `policy_window` each device waits for its own window, up to 35 days.
 *    The approval is used when the deployment is made; from then on the
 *    scheduler checks `created_by`, as for a deployment made on the page.
 *  - `cancel` (t2): pending installs only, as REST. `retry` (supervised).
 *
 * `create` and `retry` manage their own DB context (#7347, #7128): every row
 * commits before any software_install push (`commitThenDeliverWithAuth`).
 * `created_by` is the caller only when it is a `users` row (W12-D3). Every
 * write's REST twin carries `requireMfa()` (W12-D5).
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { PolicyWindowPreview } from '@breeze/shared';
import { db, hasDbAccessContext, withDbAccessContext } from '../db';
import { deploymentResults, devices, maintenanceWindows } from '../db/schema';
import { siteScopeCondition } from './aiToolsSiteScope';
import { dbAccessContextFromAuth, type AuthContext } from '../middleware/auth';
import { getUserPermissions, hasPermission, type UserPermissions } from './permissions';
import type { RouteAuditInput } from './auditEvents';
import type { AiTool } from './aiTools';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { mfaGatedToolError } from './aiToolMfaGate';
import { readDeviceWindows } from './deviceWindows';
import { policyWindowStateOf, previewPolicyWindows } from './policyWindowPreview';
import { commitThenDeliverWithAuth, createDeploymentSchema, createSoftwareDeploymentFromRequest } from './softwareDeploymentOps';
import { cancelSoftwareDeployment, retrySoftwareDeployment } from './softwareDeploymentLifecycle';
import {
  getSoftwareDeployment, getSoftwareDeploymentSummary, listSoftwareDeploymentResults, listSoftwareDeployments,
} from './softwareDeploymentQueries';
import { resolveScopedOrgId } from './softwareVersionShared';
import {
  DEPLOYMENT_TOOL_SCHEDULE_TYPES, MAX_DEPLOYMENT_DEVICE_TARGETS, SOFTWARE_DEPLOYMENT_ACTIONS, missingScheduleType,
} from './aiToolSchemasSoftware';
import {
  auditToolWrite, bounded, clampLimit, clampOffset, deviceBoundDenied, httpResult, jsonError, notFound, requireFields, str,
  thrown, verifiedUserIdOrNull,
} from './aiToolsSoftwareShared';

type Action = (typeof SOFTWARE_DEPLOYMENT_ACTIONS)[number];
const TOOL = 'manage_software_deployments';
/** The devices without a window that `preview_windows` names; the rest are counted. */
const MAX_NAMED_DEVICES = 20;

/** The route's `permissions` argument: only the site allowlist is read by these services. */
function sitePermissions(auth: AuthContext): UserPermissions | undefined {
  return auth.allowedSiteIds === undefined ? undefined : ({ allowedSiteIds: [...auth.allowedSiteIds] } as UserPermissions);
}

function inCallerContext<T>(auth: AuthContext, fn: () => Promise<T>): Promise<T> {
  return hasDbAccessContext() ? fn() : withDbAccessContext(dbAccessContextFromAuth(auth), fn);
}

/** The named devices of `preview_windows` and `create`, or the same refusal for both. */
function requestedDevices(input: Record<string, unknown>, auth: AuthContext): { deviceIds: string[] } | { refusal: string } {
  const deviceIds = Array.isArray(input.deviceIds) ? (input.deviceIds as string[]) : [];
  if (deviceIds.length === 0) return { refusal: jsonError('deviceIds is required (1-100 devices)', 'VALIDATION_ERROR') };
  if (deviceIds.length > MAX_DEPLOYMENT_DEVICE_TARGETS) return { refusal: jsonError('At most 100 devices per deployment', 'VALIDATION_ERROR') };
  if (auth.allowedDeviceIds !== undefined && deviceIds.some((id) => !auth.allowedDeviceIds!.includes(id))) return { refusal: notFound('Device') };
  return { deviceIds };
}

const HOW_TO_ADD_A_WINDOW = 'The window comes from the maintenance settings of the Configuration Policy of a device: manage_policy_feature_link adds them.';

/** The numbers need what the create needs; a device name also needs what the device list of the page needs. */
async function mayReadDevices(auth: AuthContext): Promise<boolean> {
  // An agent has no role; what it may read is decided before the tool runs.
  if (isAutomationPrincipal(auth)) return true;
  const permissions = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId ?? undefined, orgId: auth.orgId ?? undefined, scope: auth.scope,
  });
  return permissions !== null && hasPermission(permissions, 'devices', 'read');
}

/** The first devices without a window by host name. The preview has checked that the caller reaches every one of `deviceIds`. */
async function devicesWithoutWindow(auth: AuthContext, orgId: string, deviceIds: string[], now: Date) {
  const windows = await readDeviceWindows(deviceIds, now);
  const reasons = new Map<string, 'none' | 'opens_too_late'>();
  for (const [id, window] of windows) {
    const state = policyWindowStateOf(window, now);
    if (state === 'none') reasons.set(id, 'none');
    else if (state === 'too_late') reasons.set(id, 'opens_too_late');
  }
  if (reasons.size === 0) return [];
  const rows = await db.select({ id: devices.id, hostname: devices.hostname }).from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, [...reasons.keys()]), siteScopeCondition(auth, devices.siteId)))
    .orderBy(asc(devices.hostname), asc(devices.id)).limit(MAX_NAMED_DEVICES);
  return rows.map((row) => ({ deviceId: row.id, hostname: row.hostname, reason: reasons.get(row.id) }));
}

/** Quorum QW7: a device-bound session reaches a deployment only when every device in it is allowed. */
async function deploymentOutsideDeviceAxis(auth: AuthContext, deploymentId: string): Promise<boolean> {
  const allowed = auth.allowedDeviceIds;
  if (allowed === undefined) return false;
  const rows = await db.select({ deviceId: deploymentResults.deviceId }).from(deploymentResults)
    .where(eq(deploymentResults.deploymentId, deploymentId));
  return rows.length === 0 || rows.some((r) => !allowed.includes(r.deviceId));
}

/**
 * W12 review: the services answer HTTP 200 even when nothing was dispatched (a deployment whose only group failed,
 * or a retry whose re-dispatch errored). The model must not report those as done.
 */
function deploymentResult(result: { status: number; body: unknown }): string {
  const body = result.body as { data?: { status?: unknown }; message?: unknown; retriedDeviceIds?: unknown; code?: unknown; error?: unknown } | null;
  // Nothing was written: the model says so and can try again later.
  if (result.status === 409 && body?.code === 'SERVERS_UPDATING') return jsonError(String(body.error), 'SERVERS_UPDATING');
  if (result.status >= 200 && result.status < 300) {
    if (body?.data?.status === 'failed') {
      return jsonError(typeof body.message === 'string' ? body.message : 'The deployment failed to dispatch', 'DISPATCH_FAILED');
    }
    if (Array.isArray(body?.retriedDeviceIds) && typeof body?.message === 'string') {
      return jsonError(`Retry could not be dispatched: ${body.message}`, 'DISPATCH_FAILED');
    }
  }
  return httpResult(result);
}

function auditFor(auth: AuthContext, orgId: string) {
  return (event: RouteAuditInput) => auditToolWrite(auth, {
    orgId: event.orgId ?? orgId,
    action: event.action,
    resourceType: event.resourceType,
    ...(event.resourceId ? { resourceId: event.resourceId } : {}),
    ...(event.resourceName ? { resourceName: event.resourceName } : {}),
    ...(event.details ? { details: event.details } : {}),
  });
}

export function registerSoftwareDeploymentTools(aiTools: Map<string, AiTool>): void {
  aiTools.set(TOOL, {
    tier: 1,
    domain: 'patching',
    searchHint: 'deploy or install catalog software on devices; deployment status, results, cancel, retry',
    selfManagedDbContext: ['create', 'retry'],
    deviceArgs: ['deviceIds'],
    definition: {
      name: TOOL,
      description: 'Software deployments: list/summary/get/results; preview_windows (how many deviceIds have a maintenance window); create (install a catalog version or package on up to 100 deviceIds), cancel pending installs, retry failed ones. Create and retry need approval.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: [...SOFTWARE_DEPLOYMENT_ACTIONS], description: 'The action to perform' },
          orgId: { type: 'string', description: 'Organization UUID (partner scope)' },
          deploymentId: { type: 'string', description: 'Deployment UUID' },
          resultStatus: { type: 'string', enum: ['pending', 'running', 'paused', 'downloading', 'installing', 'completed', 'failed', 'cancelled', 'rollback'], description: 'results filter' },
          waiting: { type: 'boolean', description: 'results: true for only the devices that wait for their maintenance window' },
          name: { type: 'string', description: 'create: deployment name' },
          softwareVersionId: { type: 'string', description: 'create: a catalog version (uploaded or URL installer)' },
          catalogId: { type: 'string', description: 'create: a catalog item installed by its winget/Homebrew methods' },
          versionMode: { type: 'string', enum: ['latest', 'exact'], description: 'create with catalogId: version to install' },
          requestedVersion: { type: 'string', description: 'create with versionMode exact (winget only)' },
          scheduleType: { type: 'string', enum: [...DEPLOYMENT_TOOL_SCHEDULE_TYPES], description: "create: default immediate. policy_window: each device's own window; call preview_windows first and tell the person how many devices have none" },
          scheduledAt: { type: 'string', description: 'create: ISO time, with scheduleType scheduled' },
          maintenanceWindowId: { type: 'string', description: 'create: old window UUID, with scheduleType maintenance; use policy_window instead' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'create, preview_windows: target devices (max 100); retry: limit to these' },
          reason: { type: 'string', description: 'cancel: why' },
          limit: { type: 'number', description: 'Max rows; list default 25 max 100, results (default 100, max 500)' },
          offset: { type: 'number', description: 'results: rows to skip' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    handler: async (input, auth) => {
      const action = input.action as Action;
      if (!SOFTWARE_DEPLOYMENT_ACTIONS.includes(action)) return jsonError(`Unknown action: ${String(action)}`);
      const mfa = mfaGatedToolError(TOOL, action, auth);
      if (mfa) return mfa;
      const org = resolveScopedOrgId(auth, str(input.orgId));
      if ('error' in org) return org.status === 403 ? notFound('Organization') : jsonError(org.error, 'VALIDATION_ERROR');
      const orgId = org.orgId;
      const permissions = sitePermissions(auth);

      try {
        if (action === 'list' || action === 'summary') {
          const denied = deviceBoundDenied(auth, 'The deployment list');
          if (denied) return denied;
          if (action === 'summary') return bounded(await getSoftwareDeploymentSummary({ auth, permissions, orgId }));
          const limit = clampLimit(input.limit, 25, 100);
          return bounded(await listSoftwareDeployments({ auth, permissions, orgId, page: 1, limit }));
        }

        if (action === 'preview_windows') {
          const requested = requestedDevices(input, auth);
          if ('refusal' in requested) return requested.refusal;
          const { deviceIds } = requested;
          return await inCallerContext(auth, async () => {
            const now = new Date();
            const result = await previewPolicyWindows({ auth, permissions, orgId, target: { targetType: 'devices', targetIds: deviceIds }, now });
            if (result.status !== 200) return httpResult(result);
            const preview = result.body as unknown as PolicyWindowPreview;
            const { none, opensTooLate } = preview.organizations[0]!.counts.withoutWindow;
            const named = none + opensTooLate > 0 && await mayReadDevices(auth) ? await devicesWithoutWindow(auth, orgId, deviceIds, now) : [];
            return bounded({
              ...preview,
              // Listed devices that the create leaves out as well.
              devicesNotInOrganization: new Set(deviceIds.map((id) => id.toLowerCase())).size - preview.organizations[0]!.counts.devices,
              devicesWithoutWindow: named,
              moreDevicesWithoutWindow: Math.max(0, none + opensTooLate - named.length),
              ...(none + opensTooLate > 0 ? { howToAddAWindow: HOW_TO_ADD_A_WINDOW } : {}),
            });
          });
        }

        if (action === 'create') {
          const requested = requestedDevices(input, auth);
          if ('refusal' in requested) return requested.refusal;
          const { deviceIds } = requested;
          const scheduleTypeError = missingScheduleType(input);
          if (scheduleTypeError) return jsonError(scheduleTypeError, 'VALIDATION_ERROR');
          const parsed = createDeploymentSchema.safeParse({
            name: str(input.name) ?? 'AI deployment',
            ...(input.softwareVersionId !== undefined ? { softwareVersionId: input.softwareVersionId } : {}),
            ...(input.catalogId !== undefined ? { catalogId: input.catalogId } : {}),
            ...(input.versionMode !== undefined ? { versionMode: input.versionMode } : {}),
            ...(input.requestedVersion !== undefined ? { requestedVersion: input.requestedVersion } : {}),
            deploymentType: 'install',
            targetType: 'devices',
            targetIds: deviceIds,
            scheduleType: (input.scheduleType as string | undefined) ?? 'immediate',
            ...(input.scheduledAt !== undefined ? { scheduledAt: input.scheduledAt } : {}),
            ...(input.maintenanceWindowId !== undefined ? { maintenanceWindowId: input.maintenanceWindowId } : {}),
          });
          if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? 'Invalid deployment', 'VALIDATION_ERROR');
          const createdBy = await verifiedUserIdOrNull(auth);
          const result = await commitThenDeliverWithAuth(auth, async (deliveries) => {
            // Quorum QW7: a referenced maintenance window must belong to the deployment's org.
            if (parsed.data.maintenanceWindowId) {
              const [window] = await db.select({ id: maintenanceWindows.id }).from(maintenanceWindows)
                .where(and(eq(maintenanceWindows.id, parsed.data.maintenanceWindowId), eq(maintenanceWindows.orgId, orgId))).limit(1);
              if (!window) return { status: 404 as const, body: { error: 'Maintenance window not found' } };
            }
            return createSoftwareDeploymentFromRequest({
              auth, permissions, orgId, payload: parsed.data, createdBy, deliveries, audit: auditFor(auth, orgId),
            });
          });
          return deploymentResult(result);
        }

        const missing = requireFields(input, ['deploymentId'], action);
        if (missing) return missing;
        const deploymentId = String(input.deploymentId);

        if (action === 'retry') {
          const createdBy = await verifiedUserIdOrNull(auth);
          const payload = Array.isArray(input.deviceIds) ? { deviceIds: input.deviceIds as string[] } : {};
          const result = await commitThenDeliverWithAuth(auth, async (deliveries) => {
            if (await deploymentOutsideDeviceAxis(auth, deploymentId)) return { status: 404 as const, body: { error: 'Deployment not found' } };
            return retrySoftwareDeployment({
              auth, permissions, orgId, deploymentId, payload, createdBy, deliveries, audit: auditFor(auth, orgId),
            });
          });
          return deploymentResult(result);
        }

        return await inCallerContext(auth, async () => {
          if (await deploymentOutsideDeviceAxis(auth, deploymentId)) return notFound('Deployment');
          if (action === 'get') {
            const deployment = await getSoftwareDeployment({ auth, permissions, orgId, deploymentId });
            return deployment ? bounded({ deployment }) : notFound('Deployment');
          }
          if (action === 'results') {
            const page = await listSoftwareDeploymentResults({
              auth, permissions, orgId, deploymentId,
              status: input.resultStatus as Parameters<typeof listSoftwareDeploymentResults>[0]['status'],
              ...(input.waiting === true ? { waiting: true } : {}),
              limit: clampLimit(input.limit, 100, 500), offset: clampOffset(input.offset),
            });
            return page ? bounded(page) : notFound('Deployment');
          }
          // cancel
          const result = await cancelSoftwareDeployment({
            auth, permissions, orgId, deploymentId,
            payload: typeof input.reason === 'string' ? { reason: input.reason } : {},
            audit: auditFor(auth, orgId),
          });
          return httpResult(result);
        });
      } catch (error) {
        return thrown(TOOL, error);
      }
    },
  });
}
