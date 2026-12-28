import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { alerts, devices, tickets } from '../db/schema';
import { authMiddleware, requireScope, type AuthContext } from '../middleware/auth';
import { TICKET_OPEN_STATUSES } from '../services/openWorkStatuses';
import { getUserPermissions, hasPermission, PERMISSIONS } from '../services/permissions';
import { alertDevicesJoinOn, alertSiteScopeCondition } from './alerts/helpers';
import { buildScopeConditions, SCOPE_MISSING, ticketSiteScopeCondition } from './tickets/siteScope';

/**
 * The menu shows "99+" above 99, so counting stops at 100. Every open tab asks
 * once a minute: an exact count of a large partner's alerts is not worth it.
 */
const COUNT_CAP = 100;

const querySchema = z.object({ orgId: z.string().guid().optional() });

export const navCountRoutes = new Hono();

navCountRoutes.use('*', authMiddleware);

/** Active alerts, as `/alerts/summary` counts them in `byStatus.active`. */
async function countActiveAlerts(auth: AuthContext, orgId: string | undefined, allowedSiteIds: string[] | undefined): Promise<number> {
  const conditions: SQL[] = [eq(alerts.status, 'active')];
  const access = auth.orgCondition(alerts.orgId);
  if (access) conditions.push(access);
  if (orgId) conditions.push(eq(alerts.orgId, orgId));
  const siteCondition = alertSiteScopeCondition(allowedSiteIds);
  if (siteCondition) conditions.push(siteCondition);

  const rows = db.select({ one: sql`1`.as('one') }).from(alerts);
  const capped = (siteCondition ? rows.leftJoin(devices, alertDevicesJoinOn()) : rows)
    .where(and(...conditions)).limit(COUNT_CAP).as('capped');
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(capped);
  return row?.count ?? 0;
}

/** The caller's own open tickets, as `/tickets/stats` counts them in `mine`. */
async function countOwnOpenTickets(auth: AuthContext, orgId: string | undefined): Promise<number> {
  const tenant = buildScopeConditions(auth);
  if (tenant === SCOPE_MISSING) return 0;
  const siteCondition = ticketSiteScopeCondition(auth);
  const capped = db.select({ one: sql`1`.as('one') }).from(tickets).where(and(
    ...tenant,
    eq(tickets.assignedTo, auth.user.id),
    inArray(tickets.status, [...TICKET_OPEN_STATUSES]),
    isNull(tickets.deletedAt),
    isNull(tickets.mergedIntoTicketId),
    orgId ? eq(tickets.orgId, orgId) : undefined,
    siteCondition,
  )).limit(COUNT_CAP).as('capped');
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(capped);
  return row?.count ?? 0;
}

// GET /nav/counts - What waits behind Alerts and Tickets in the web menu.
// A count the caller may not read is left out, never sent as 0.
navCountRoutes.get(
  '/counts',
  requireScope('organization', 'partner', 'system'),
  zValidator('query', querySchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId } = c.req.valid('query');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required' }, 403);
    }
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }

    const perms = await getUserPermissions(auth.user.id, {
      partnerId: auth.partnerId || undefined,
      orgId: auth.orgId || undefined,
      scope: auth.scope,
    });
    const may = ({ resource, action }: { resource: string; action: string }) =>
      perms !== null && hasPermission(perms, resource, action);

    const body: { alerts?: number; tickets?: number } = {};
    if (may(PERMISSIONS.ALERTS_READ)) body.alerts = await countActiveAlerts(auth, orgId, perms?.allowedSiteIds);
    if (may(PERMISSIONS.TICKETS_READ)) body.tickets = await countOwnOpenTickets(auth, orgId);
    return c.json(body);
  },
);
