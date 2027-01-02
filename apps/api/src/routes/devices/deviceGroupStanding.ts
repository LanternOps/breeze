/**
 * GET /devices/:id/groups (#14588): the device groups a device is in, as the
 * viewer may see them, whether jobs aimed at each group run on the device,
 * and its admission state in a reviewed group
 * (`services/deviceGroupStanding.ts`). Read only.
 *
 * `routes/devices/groups.ts` serves `/devices/groups`, the groups themselves.
 */
import { Hono } from 'hono';
import type { DeviceGroupStandings } from '@breeze/shared';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { listDeviceGroupStandings } from '../../services/deviceGroupStanding';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';

export const deviceGroupStandingRoutes = new Hono();

deviceGroupStandingRoutes.use('*', authMiddleware);

deviceGroupStandingRoutes.get(
  '/:id/groups',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const device = await getDeviceWithOrgAndSiteCheck(c, c.req.param('id')!, auth);
    if (device === SITE_ACCESS_DENIED) return c.json({ error: 'Access to this site denied' }, 403);
    if (!device) return c.json({ error: 'Device not found' }, 404);

    const permissions = c.get('permissions') as UserPermissions | undefined;
    const body: DeviceGroupStandings = {
      data: await listDeviceGroupStandings(device, auth, permissions),
      siteLimited: Boolean(permissions?.allowedSiteIds),
    };
    return c.json(body);
  },
);
