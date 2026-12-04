import { Hono } from 'hono';
import { z } from 'zod';
import { inArray } from 'drizzle-orm';
import type { StorageRunwayResponse } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { deviceVolumes, devices } from '../db/schema';
import { requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { normalizeSiteAllowlist } from '../services/siteAllowlist';
import { utcDay } from '../services/deviceVolumeHistory';
import { listStorageRunway, STORAGE_RUNWAY_MAX_LIMIT, type StorageRunwayWindow } from '../services/storageRunway';
import { resolveAnalyticsOrgScope } from './analyticsQueryScope';

/**
 * `GET /analytics/storage-runway` (disk space over time, #13090, contract C5,
 * spec §7.2): every growing volume the caller may see, soonest to fill first,
 * from the nightly job's stored forecasts.
 *
 * Mounted under `analyticsRoutes` after its `authMiddleware`, so it inherits
 * authentication. The org scope (with the `?orgId=` narrowing), the caller's
 * site list and an exact-device allowlist all become SQL conditions applied
 * to the rows and to both counts; an empty site or device list returns the
 * empty page without a read.
 */
export const analyticsStorageRunwayRoutes = new Hono();

const storageRunwayQuerySchema = z.object({
  withinDays: z.enum(['30', '90', '180', 'all']).default('90'),
  orgId: z.string().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(STORAGE_RUNWAY_MAX_LIMIT).default(50),
});

analyticsStorageRunwayRoutes.get(
  '/storage-runway',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', storageRunwayQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const query = c.req.valid('query');
    const { page, limit } = query;

    const orgScope = resolveAnalyticsOrgScope(auth, query.orgId);
    if (!orgScope.ok) {
      return c.json({ error: orgScope.error }, orgScope.status);
    }

    const empty: StorageRunwayResponse = { data: [], pagination: { page, limit, total: 0 }, gatheringCount: 0 };
    const perms = c.get('permissions') as UserPermissions | undefined;
    const allowedSiteIds = normalizeSiteAllowlist(perms?.allowedSiteIds);
    const allowedDeviceIds = auth.allowedDeviceIds;
    if (allowedSiteIds?.length === 0 || allowedDeviceIds?.length === 0) {
      return c.json(empty);
    }

    const withinDays: StorageRunwayWindow = query.withinDays === 'all' ? 'all' : (Number(query.withinDays) as 30 | 90 | 180);
    const result = await listStorageRunway({
      scope: [
        orgScope.orgCondition(deviceVolumes.orgId),
        allowedSiteIds ? inArray(devices.siteId, [...allowedSiteIds]) : undefined,
        allowedDeviceIds ? inArray(deviceVolumes.deviceId, [...allowedDeviceIds]) : undefined,
      ],
      withinDays,
      page,
      limit,
      today: utcDay(new Date()),
    });
    return c.json(result);
  },
);
