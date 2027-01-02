import { Hono } from 'hono';
import { and, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { agentLogs } from '../../db/schema';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { getDeviceWithOrgAndSiteCheck, getPagination, SITE_ACCESS_DENIED } from './helpers';
import { escapeLike } from '../../utils/sql';
import { PERMISSIONS } from '../../services/permissions';
import { redactAgentLogRow } from '../../services/logRedaction';

export const watchdogLogsRoutes = new Hono();

watchdogLogsRoutes.use('*', authMiddleware);

// GET /devices/:id/watchdog-logs — Query watchdog health journal logs
// Both writers use the plain component 'watchdog': the heartbeat (the restarts a
// watchdog in failover reports) and the breeze-watchdog process (its journal, via
// the agent logs endpoint). 'watchdog.<part>' counts as well.
watchdogLogsRoutes.get(
  '/:id/watchdog-logs',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const query = c.req.query();

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    // Base condition: this device's logs, both watchdog component forms only
    const conditions: SQL[] = [
      eq(agentLogs.deviceId, device.id),
      or(ilike(agentLogs.component, 'watchdog'), ilike(agentLogs.component, 'watchdog.%'))!,
    ];

    // Filter by level(s): ?level=warn or ?level=warn,error
    if (query.level) {
      const validLevels = ['debug', 'info', 'warn', 'error'] as const;
      type LogLevel = typeof validLevels[number];
      const levels = query.level.split(',').filter(
        (l): l is LogLevel => (validLevels as readonly string[]).includes(l)
      );
      if (levels.length > 0) {
        conditions.push(inArray(agentLogs.level, levels));
      }
    }

    // Filter by component sub-path: ?component=watchdog.start
    if (query.component) {
      conditions.push(eq(agentLogs.component, query.component));
    }

    // Explicit ranges are event-time investigations. Default recency below is
    // receipt-time so an agent clock cannot pin a row ahead of newer evidence.
    if (query.since) {
      const d = new Date(query.since);
      if (isNaN(d.getTime())) {
        return c.json({ error: 'Invalid since date' }, 400);
      }
      conditions.push(gte(agentLogs.timestamp, d));
    }
    if (query.until) {
      const d = new Date(query.until);
      if (isNaN(d.getTime())) {
        return c.json({ error: 'Invalid until date' }, 400);
      }
      conditions.push(lte(agentLogs.timestamp, d));
    }

    // Message + fields text search: ?search=keyword
    if (query.search) {
      const pattern = `%${escapeLike(query.search)}%`;
      conditions.push(
        sql`(${agentLogs.message} ILIKE ${pattern} OR ${agentLogs.fields}::text ILIKE ${pattern})` as any
      );
    }

    const { limit, offset } = getPagination(
      { page: query.page, limit: query.limit },
      500
    );

    let rows: typeof agentLogs.$inferSelect[];
    let total: number;

    try {
      const [rowsResult, countRows] = await Promise.all([
        db
          .select()
          .from(agentLogs)
          .where(and(...conditions))
          // Receipt time dominates. Ingest writes up to 100 rows in one INSERT,
          // so a whole batch shares created_at to the microsecond and the random
          // uuid id would shuffle it; agent event time only breaks ties WITHIN a
          // single receipt instant, which cannot reorder rows across receipts.
          .orderBy(desc(agentLogs.createdAt), desc(agentLogs.timestamp), desc(agentLogs.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(agentLogs)
          .where(and(...conditions)),
      ]);
      rows = rowsResult;
      total = countRows[0]?.total ?? 0;
    } catch (err) {
      console.error(`[WatchdogLogs] Query failed for device ${deviceId}:`, err);
      return c.json({ error: 'Failed to query watchdog logs' }, 500);
    }

    return c.json({ logs: rows.map((row) => redactAgentLogRow(row)), total, limit, offset });
  }
);
