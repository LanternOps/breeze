import { Hono } from 'hono';
import { and, asc, desc, eq, getTableColumns, gte, ilike, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { deviceHardware, deviceDisks, deviceNetwork, deviceConnections, deviceIpHistory, deviceMemoryModules } from '../../db/schema';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { DEVICE_HARDWARE_READ_COLUMNS } from '../../services/deviceHardwareColumns';
import { utcDay } from '../../services/deviceVolumeHistory';
import { loadDeviceVolumeHistory, resolveHistoryWindow } from '../../services/deviceVolumeHistoryRead';
import { decodeCleanupRunCursor, encodeCleanupRunCursor } from '../../services/filesystemCleanupRuns';
import { zValidator } from '../../lib/validation';
import { escapeLike } from '../../utils/sql';
import { diskHistoryQuerySchema } from './schemas';

export const hardwareRoutes = new Hono();

hardwareRoutes.use('*', authMiddleware);

// GET /devices/:id/hardware - Get device hardware with disks, network adapters
// and per-slot memory modules (#5351)
hardwareRoutes.get(
  '/:id/hardware',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const [hardware] = await db
      .select(DEVICE_HARDWARE_READ_COLUMNS)
      .from(deviceHardware)
      .where(eq(deviceHardware.deviceId, deviceId))
      .limit(1);

    // Get disk drives
    const diskDrives = await db
      .select()
      .from(deviceDisks)
      .where(eq(deviceDisks.deviceId, deviceId));

    // Get network adapters
    const networkInterfaces = await db
      .select()
      .from(deviceNetwork)
      .where(eq(deviceNetwork.deviceId, deviceId));

    // Per-slot memory inventory (#5351), in the order the agent reported the
    // slots. Empty slots are rows with populated = false. An empty list with a
    // NULL hardware.memoryObservedAt means "not reported yet" (older agent).
    const memoryModules = await db
      .select()
      .from(deviceMemoryModules)
      .where(eq(deviceMemoryModules.deviceId, deviceId))
      .orderBy(asc(deviceMemoryModules.slotIndex), asc(deviceMemoryModules.id));

    return c.json({
      hardware: hardware || null,
      diskDrives,
      networkInterfaces,
      memoryModules
    });
  }
);

// GET /devices/:id/network - Get device network adapters
hardwareRoutes.get(
  '/:id/network',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const networkInterfaces = await db
      .select()
      .from(deviceNetwork)
      .where(eq(deviceNetwork.deviceId, deviceId));

    return c.json({ data: networkInterfaces });
  }
);

const isoInstant = z.string().datetime({ offset: true }).transform((value) => new Date(value));

const ipHistoryQuerySchema = z.object({
  // Out of range is moved into range, as it always was here.
  limit: z.string().optional().transform((value) => {
    const limit = Number.parseInt(value ?? '', 10);
    return Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
  }),
  offset: z.string().optional().transform((value) => Math.max(Number.parseInt(value ?? '', 10) || 0, 0)),
  cursor: z.string().max(100).optional(),
  active_only: z.string().optional().transform((value) => value === 'true'),
  interface: z.string().max(1000).optional(),
  assignment: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']).optional(),
  ip_type: z.enum(['ipv4', 'ipv6']).optional(),
  search: z.string().max(200).optional(),
  from: isoInstant.optional(),
  to: isoInstant.optional(),
});

/** More names than a filter can usefully offer. */
const MAX_INTERFACE_NAMES = 200;

// GET /devices/:id/ip-history - Get historical IP assignments for a device,
// those first seen last on top. `cursor` goes on behind the last row of a page:
// unlike `offset` it skips and repeats nothing when a new address arrives.
// `from` and `to` find what was in use at some time between them.
hardwareRoutes.get(
  '/:id/ip-history',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', ipHistoryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const query = c.req.valid('query');
    const { limit } = query;

    const cursor = query.cursor === undefined ? null : decodeCleanupRunCursor(query.cursor);
    if (query.cursor !== undefined && !cursor) {
      return c.json({ error: 'cursor is not a valid cursor' }, 400);
    }

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const conditions = [eq(deviceIpHistory.deviceId, deviceId)];
    if (query.active_only) conditions.push(eq(deviceIpHistory.isActive, true));
    if (query.interface) conditions.push(eq(deviceIpHistory.interfaceName, query.interface));
    if (query.assignment) conditions.push(eq(deviceIpHistory.assignmentType, query.assignment));
    if (query.ip_type) conditions.push(eq(deviceIpHistory.ipType, query.ip_type));
    if (query.from) conditions.push(gte(deviceIpHistory.lastSeen, query.from));
    if (query.to) conditions.push(lte(deviceIpHistory.firstSeen, query.to));
    // Each word in one of the fields: "ipv4 dhcp" finds the addresses that are both.
    for (const word of new Set(query.search?.split(/\s+/).filter(Boolean))) {
      const pattern = `%${escapeLike(word)}%`;
      conditions.push(or(
        ilike(deviceIpHistory.ipAddress, pattern),
        ilike(deviceIpHistory.interfaceName, pattern),
        ilike(deviceIpHistory.ipType, pattern),
        sql`${deviceIpHistory.assignmentType}::text ILIKE ${pattern}`,
        ilike(deviceIpHistory.macAddress, pattern),
        ilike(deviceIpHistory.gateway, pattern),
        ilike(deviceIpHistory.subnetMask, pattern),
        sql`array_to_string(${deviceIpHistory.dnsServers}, ' ') ILIKE ${pattern}`,
      )!);
    }
    if (cursor) {
      conditions.push(sql`(${deviceIpHistory.firstSeen}, ${deviceIpHistory.id}) < (${cursor.requestedAt}::timestamp, ${cursor.id}::uuid)`);
    }

    try {
      const rows = await db
        .select({
          ...getTableColumns(deviceIpHistory),
          // A Date keeps milliseconds only, and the next page must start at the exact place.
          position: sql<string>`to_char(${deviceIpHistory.firstSeen}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(deviceIpHistory)
        .where(and(...conditions))
        .orderBy(desc(deviceIpHistory.firstSeen), desc(deviceIpHistory.id))
        .limit(limit + 1)
        .offset(cursor ? 0 : query.offset);

      const page = rows.slice(0, limit);
      const last = page[page.length - 1];

      // For the filter: the interfaces of the whole history, not only those on this page.
      // None at all means that the device has no history.
      const interfaces = cursor || query.offset > 0 ? undefined : await db
        .selectDistinct({ name: deviceIpHistory.interfaceName })
        .from(deviceIpHistory)
        .where(eq(deviceIpHistory.deviceId, deviceId))
        .orderBy(asc(deviceIpHistory.interfaceName))
        .limit(MAX_INTERFACE_NAMES + 1);

      return c.json({
        deviceId,
        count: page.length,
        data: page.map(({ position: _position, ...row }) => row),
        nextCursor: rows.length > limit && last ? encodeCleanupRunCursor({ requestedAt: last.position, id: last.id }) : null,
        ...(interfaces && {
          interfaces: interfaces.slice(0, MAX_INTERFACE_NAMES).map((row) => row.name),
          interfacesTruncated: interfaces.length > MAX_INTERFACE_NAMES,
        }),
      });
    } catch (err) {
      const errorCode = (err as Record<string, unknown>)?.code ?? 'UNKNOWN';
      console.error(`[devices] ip-history query failed for ${deviceId} (dbError=${errorCode}):`, err);
      return c.json({ error: 'Failed to fetch IP history' }, 500);
    }
  }
);

// GET /devices/:id/disks - Get device disk drives
hardwareRoutes.get(
  '/:id/disks',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const diskDrives = await db
      .select()
      .from(deviceDisks)
      .where(eq(deviceDisks.deviceId, deviceId));

    return c.json({ data: diskDrives });
  }
);

// GET /devices/:id/disks/history - Per-volume daily disk history and the
// projected full date (disk space over time, #13090). Read-only; same scope,
// permission and org/site device check as GET /:id/disks, all before any read.
hardwareRoutes.get(
  '/:id/disks/history',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', diskHistoryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const query = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const now = new Date();
    const window = resolveHistoryWindow(query, utcDay(now));
    return c.json(await loadDeviceVolumeHistory({ id: device.id, orgId: device.orgId, osType: device.osType }, window, now));
  }
);

// GET /devices/:id/connections - Get active network connections
hardwareRoutes.get(
  '/:id/connections',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const connections = await db
      .select()
      .from(deviceConnections)
      .where(eq(deviceConnections.deviceId, deviceId));

    return c.json({ data: connections });
  }
);
