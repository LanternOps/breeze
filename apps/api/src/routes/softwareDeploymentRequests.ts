/**
 * #13183 — fleet software deployments: one partner-owned package to
 * partner-wide device groups, one deployment per organization, joined by a
 * client-made request id. Mounted at `/software/deployment-requests` (before
 * `/software`, index.ts).
 *
 * Every route answers only a partner user with access to every organization
 * and no site list (`fleetDeploymentAccess`); every other caller gets 403 with
 * the requirement it misses. The two POSTs also need `devices.execute` and MFA,
 * as `POST /software/deployments` does; the reads need `devices.read`.
 *
 * `POST /` is self-managed (middleware/selfManagedDbContextRoutes.ts): it runs
 * with no ambient request transaction, writes each organization's rows in its
 * own short transaction and pushes installs only after each commits
 * (services/fleetDeploymentRequests.ts). `POST /software/deployments` and
 * `POST /software/deploy` keep refusing partner groups.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { writeRouteAudit, type RouteAuditInput } from '../services/auditEvents';
import {
  createFleetDeploymentRequest,
  getFleetDeploymentRequest,
  listFleetDeploymentRequests,
  previewFleetDeploymentRequest,
} from '../services/fleetDeploymentRequests';
import {
  fleetDeploymentAccess,
  fleetDeploymentPreviewSchema,
  fleetDeploymentRequestSchema,
} from '../services/fleetDeploymentTargets';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { deploymentListFilterFields } from '../services/softwareDeploymentQueries';

export const softwareDeploymentRequestRoutes = new Hono();
softwareDeploymentRequestRoutes.use('*', authMiddleware);

const requireRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

/** The caller class, or the 403 to send. */
function callerPartner(c: Context): { partnerId: string } | Response {
  const access = fleetDeploymentAccess(c.get('auth'), c.get('permissions') as UserPermissions | undefined);
  if (access.kind === 'denied') return c.json({ error: access.error, code: access.code }, access.status);
  return { partnerId: access.partnerId };
}

export const listQuerySchema = z.object({
  ...deploymentListFilterFields,
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const requestIdParamSchema = z.object({ requestId: z.string().guid() });

// POST / — create (self-managed: no ambient request transaction).
softwareDeploymentRequestRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireExecute,
  requireMfa(),
  zValidator('json', fleetDeploymentRequestSchema),
  async (c) => {
    const caller = callerPartner(c);
    if (caller instanceof Response) return caller;
    const auth = c.get('auth');
    const result = await createFleetDeploymentRequest({
      auth,
      permissions: c.get('permissions') as UserPermissions | undefined,
      partnerId: caller.partnerId,
      payload: c.req.valid('json'),
      createdBy: auth.user?.id ?? null,
      audit: (event: RouteAuditInput) => writeRouteAudit(c, event),
    });
    return c.json(result.body, result.status);
  },
);

// POST /preview — what the request would reach, per organization; creates nothing.
softwareDeploymentRequestRoutes.post(
  '/preview',
  requireScope('organization', 'partner', 'system'),
  requireExecute,
  requireMfa(),
  zValidator('json', fleetDeploymentPreviewSchema),
  async (c) => {
    const caller = callerPartner(c);
    if (caller instanceof Response) return caller;
    const result = await previewFleetDeploymentRequest({
      auth: c.get('auth'),
      partnerId: caller.partnerId,
      payload: c.req.valid('json'),
    });
    return c.json(result.body, result.status);
  },
);

// GET / — fleet requests, newest first.
softwareDeploymentRequestRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireRead,
  zValidator('query', listQuerySchema),
  async (c) => {
    const caller = callerPartner(c);
    if (caller instanceof Response) return caller;
    return c.json(await listFleetDeploymentRequests({ auth: c.get('auth'), ...c.req.valid('query') }), 200);
  },
);

// GET /:requestId — one request's deployments per organization.
softwareDeploymentRequestRoutes.get(
  '/:requestId',
  requireScope('organization', 'partner', 'system'),
  requireRead,
  zValidator('param', requestIdParamSchema),
  async (c) => {
    const caller = callerPartner(c);
    if (caller instanceof Response) return caller;
    const request = await getFleetDeploymentRequest({ auth: c.get('auth'), requestId: c.req.valid('param').requestId.toLowerCase() });
    if (!request) return c.json({ error: 'Fleet deployment request not found', code: 'NOT_FOUND' }, 404);
    return c.json(request, 200);
  },
);
