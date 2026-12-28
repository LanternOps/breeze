import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { eq, and, desc, gte, lte, ne } from 'drizzle-orm';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { db } from '../../db';
import { alerts, alertRules, alertTemplates } from '../../db/schema';
import { PERMISSIONS } from '../../services/permissions';
import { fillDevicePlaceholders } from '@breeze/shared';
import { alertTopologySiteGate } from '../alerts/helpers';

export const alertsRoutes = new Hono();

alertsRoutes.use('*', authMiddleware);

const alertsQuerySchema = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved', 'dismissed', 'all']).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  limit: z.string().optional().transform(v => v ? parseInt(v, 10) : 50),
});

// GET /devices/:id/alerts - Get device alerts
alertsRoutes.get(
  '/:id/alerts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', alertsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id');
    const query = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    // Build query conditions
    const conditions = [eq(alerts.deviceId, deviceId)];
    // A site-owned topology alert whose origin is this device is shown only
    // when its OWNING topology site is in the caller's scope (M3-D6).
    const topologySiteGate = alertTopologySiteGate(auth.allowedSiteIds);
    if (topologySiteGate) conditions.push(topologySiteGate);

    if (query.status && query.status !== 'all') {
      conditions.push(eq(alerts.status, query.status));
    } else {
      // 'all' / omitted still hides dismissed alerts — they're permanently
      // closed and only shown when requested by name.
      conditions.push(ne(alerts.status, 'dismissed'));
    }

    if (query.startDate) {
      conditions.push(gte(alerts.triggeredAt, new Date(query.startDate)));
    }

    if (query.endDate) {
      conditions.push(lte(alerts.triggeredAt, new Date(query.endDate)));
    }

    // Fetch alerts with rule and template info
    const deviceAlerts = await db
      .select({
        id: alerts.id,
        title: alerts.title,
        message: alerts.message,
        severity: alerts.severity,
        status: alerts.status,
        triggeredAt: alerts.triggeredAt,
        acknowledgedAt: alerts.acknowledgedAt,
        resolvedAt: alerts.resolvedAt,
        suppressedUntil: alerts.suppressedUntil,
        ruleName: alertRules.name,
        templateName: alertTemplates.name,
      })
      .from(alerts)
      .leftJoin(alertRules, eq(alerts.ruleId, alertRules.id))
      .leftJoin(alertTemplates, eq(alertRules.templateId, alertTemplates.id))
      .where(and(...conditions))
      .orderBy(desc(alerts.triggeredAt))
      .limit(query.limit);

    const deviceLabel = device.displayName || device.hostname;
    const data = deviceAlerts.map((alert) => {
      const title = fillDevicePlaceholders(alert.title, deviceLabel);
      const message = alert.message ? fillDevicePlaceholders(alert.message, deviceLabel) : alert.message;
      return {
        id: alert.id,
        title,
        message: message || title,
        summary: title,
        severity: alert.severity,
        status: alert.status,
        createdAt: alert.triggeredAt?.toISOString(),
        timestamp: alert.triggeredAt?.toISOString(),
        acknowledgedAt: alert.acknowledgedAt?.toISOString(),
        resolvedAt: alert.resolvedAt?.toISOString(),
        // As GET /alerts sends it: null on a suppressed alert means that the
        // suppression has no end, so the field is never left out.
        suppressedUntil: alert.suppressedUntil?.toISOString() ?? null,
        ruleName: alert.ruleName,
        templateName: alert.templateName,
      };
    });

    return c.json({ data });
  }
);
