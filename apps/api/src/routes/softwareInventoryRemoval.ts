/**
 * Remove a discovered application from devices (#8959 W3a), mounted at
 * `/software-inventory` BEFORE `softwareInventoryRoutes` (index.ts), so that
 * router's `/:name/...` routes and wildcard middleware never see these paths.
 *
 *   POST /remove/preview   devices.execute, no MFA (read-only)
 *   POST /remove           devices.execute + MFA
 *   POST /removals/stop    devices.execute + MFA
 *   GET  /removals         devices.read
 *
 * One title per request; at most SOFTWARE_REMOVAL_MAX_DEVICES devices per
 * request across all organizations; one run per organization. The remove
 * route takes the exact device ids the preview returned and never widens them.
 */
import { Hono } from 'hono';
import { softwareRemovalPreviewSchema } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { authMiddleware, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { buildRemovalPreview } from '../services/softwareRemoval/preview';
import { resolveRemovalScope } from '../services/softwareRemoval/scope';

export const softwareInventoryRemovalRoutes = new Hono();

const requireDevicesExecute = requirePermission(
  PERMISSIONS.DEVICES_EXECUTE.resource,
  PERMISSIONS.DEVICES_EXECUTE.action,
);

// Middleware is attached per route, never with `use('*')`: this router shares
// the `/software-inventory` prefix with softwareInventoryRoutes, and Hono
// flattens mounts, so a wildcard here would also run on that router's paths.
const base = [authMiddleware, requireScope('organization', 'partner', 'system')] as const;

// Read-only and arms nothing, like /software-policies/:id/remediate/preview,
// so no MFA. It takes devices.execute rather than read so a user who cannot
// run the removal is not shown its target list.
softwareInventoryRemovalRoutes.post(
  '/remove/preview',
  ...base,
  requireDevicesExecute,
  zValidator('json', softwareRemovalPreviewSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const input = c.req.valid('json');

    const scope = resolveRemovalScope(auth, perms, input.orgId);
    if ('error' in scope) return c.json({ error: scope.error }, scope.status);

    const preview = await buildRemovalPreview({
      scope,
      title: { name: input.name, ...(input.vendor ? { vendor: input.vendor } : {}) },
      ...(input.orgId ? { orgId: input.orgId } : {}),
    });
    return c.json(preview);
  },
);
