import { Hono } from 'hono';
import { and, count, desc, eq, inArray, isNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';

import { zValidator } from '../../lib/validation';
import { db } from '../../db';
import { devices, organizations, securityScans } from '../../db/schema';
import { requirePermission, requireScope } from '../../middleware/auth';
import { siteScopeCondition } from '../../services/aiToolsSiteScope';
import { notParkedDeviceCondition } from '../../services/unassignedPool/selectorPredicate';
import { getPagination } from './helpers';
import { scanFailureReasons, toScanListItem, undeliveredCommandIds } from './scanListItem';
import { listFleetScansQuerySchema } from './schemas';

const ACTIVE_STATUSES = ['queued', 'running'];

/**
 * The scans the list held at `asOf`, so that a scan that starts or ends while
 * someone goes through the pages moves no row to another page. An ended scan
 * joins the list when it ends; its place in it, by its start, no longer changes.
 * So does one in a list of a status that ends a scan, whether or not `state` says so.
 * Active scans leave the list as they end, whatever the moment.
 */
function heldAt(asOf: Date, state: 'active' | 'ended' | undefined, status: string | undefined): SQL | undefined {
  const ended = state === 'ended' || (status !== undefined && !ACTIVE_STATUSES.includes(status));
  const since = ended ? securityScans.completedAt : securityScans.startedAt;
  return or(isNull(since), lte(since, asOf));
}

export const fleetScansRoutes = new Hono();

// The newest scans of all devices the caller may see. The device decides who sees
// a scan and in which organization: the devices are those of the device list, so a
// decommissioned one, a Quick Support session and a parked device have none here, and
// the scans of a moved device are with its present organization.
fleetScansRoutes.get(
  '/scans',
  requireScope('organization', 'partner', 'system'),
  requirePermission('devices', 'read'),
  zValidator('query', listFleetScansQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);
    const asOf = query.asOf ? new Date(query.asOf) : new Date();

    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }

    const where = and(
      ne(devices.status, 'decommissioned'),
      eq(devices.isEphemeral, false),
      notParkedDeviceCondition(),
      auth.orgCondition(devices.orgId),
      query.orgId ? eq(devices.orgId, query.orgId) : undefined,
      siteScopeCondition(auth, devices.siteId),
      query.deviceId ? eq(devices.id, query.deviceId) : undefined,
      query.sweepId ? eq(securityScans.sweepId, query.sweepId) : undefined,
      query.status ? eq(securityScans.status, query.status) : undefined,
      query.state === 'active' ? inArray(securityScans.status, ACTIVE_STATUSES) : undefined,
      query.state === 'ended' ? notInArray(securityScans.status, ACTIVE_STATUSES) : undefined,
      heldAt(asOf, query.state, query.status),
    );

    const [counted] = await db
      .select({ total: count() })
      .from(securityScans)
      .innerJoin(devices, eq(devices.id, securityScans.deviceId))
      .where(where);
    const total = Number(counted?.total ?? 0);

    const rows = await db
      .select({
        scan: securityScans,
        device: { id: devices.id, hostname: devices.hostname, displayName: devices.displayName, orgId: devices.orgId },
        orgName: organizations.name,
      })
      .from(securityScans)
      .innerJoin(devices, eq(devices.id, securityScans.deviceId))
      .leftJoin(organizations, eq(organizations.id, devices.orgId))
      .where(where)
      .orderBy(sql`${securityScans.startedAt} desc nulls last`, desc(securityScans.id))
      .limit(limit)
      .offset(offset);

    const undelivered = await undeliveredCommandIds(rows.map((row) => row.scan));
    const reasons = await scanFailureReasons(rows.map((row) => row.scan));

    return c.json({
      data: rows.map((row) => ({
        ...toScanListItem(row.scan, row.device, undelivered),
        orgName: row.orgName,
        failureReason: reasons.get(row.scan.id) ?? null,
      })),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      asOf: asOf.toISOString(),
    });
  },
);
