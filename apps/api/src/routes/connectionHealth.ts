import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, gt, inArray, isNotNull, isNull, ne, or, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { connectionHealthIncidents as chi } from '../db/schema';
import { authMiddleware, requirePermission, requireScope } from '../middleware/auth';
import { zValidator } from '../lib/validation';
import { PERMISSIONS, hasPermission } from '../services/permissions';
import { shownSyncError } from '../services/backupProviders/syncErrorText';
import { permissionFromText } from '../services/connectionHealth/store';
import { remedyFor } from '../services/connectionHealth/remedy';
import { canManagePartnerWidePolicies } from '../services/partnerWideAccess';
import { registerConnectionHealthSettingsRoutes } from './connectionHealthSettings';

// Read-only view of connection health incidents (spec 2026-10-15). Only the
// reconciler writes this table. Rows are narrowed by RLS (request DB context)
// and by the incident's view_permission, both BEFORE the row limit: the caller's
// permitted view permissions go into the WHERE, so rows they cannot see never
// use up the page. Pending rows (opened_at IS NULL) are never returned.
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 500;
const querySchema = z.object({ status: z.enum(['open', 'recent']).default('open') });

export const connectionHealthRoutes = new Hono();
connectionHealthRoutes.use('*', authMiddleware);

connectionHealthRoutes.get(
  '/incidents',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  zValidator('query', querySchema),
  async (c) => {
    const { status } = c.req.valid('query');
    const auth = c.get('auth');
    const perms = c.get('permissions');

    const statusWhere = (status === 'open'
      ? and(isNull(chi.resolvedAt), isNotNull(chi.openedAt))
      : and(
          isNotNull(chi.openedAt),
          isNotNull(chi.resolvedAt),
          gt(chi.resolvedAt, new Date(Date.now() - RECENT_MS)),
        )) as SQL;

    // Partner webhook plumbing, including its incidents, is private to full
    // partner administrators (OD1). RLS alone admits selected-org partners.
    const canViewPartnerWebhooks = canManagePartnerWidePolicies(auth);
    const visibleWhere = canViewPartnerWebhooks
      ? statusWhere
      : and(statusWhere, or(ne(chi.sourceKind, 'webhook'), isNotNull(chi.orgId))) as SQL;
    let where: SQL = visibleWhere;
    if (auth.scope !== 'system') {
      // The distinct view permissions present under the same filter (RLS-narrowed,
      // a handful of values), kept to those the caller holds.
      const present = await db
        .selectDistinct({ viewPermission: chi.viewPermission })
        .from(chi)
        .where(visibleWhere);
      const allowed = present.map((p) => p.viewPermission).filter((text) => {
        const p = permissionFromText(text);
        return !!perms && hasPermission(perms, p.resource, p.action);
      });
      if (allowed.length === 0) return c.json({ data: [], truncated: false });
      where = and(visibleWhere, inArray(chi.viewPermission, allowed)) as SQL;
    }

    // id breaks ties, so rows written in the same reconcile keep a stable order.
    const order = status === 'open'
      ? [desc(chi.openedAt), desc(chi.id)]
      : [desc(chi.resolvedAt), desc(chi.id)];
    const rows = await db.select().from(chi).where(where).orderBy(...order).limit(MAX_ROWS + 1);

    const visibleRows = rows
      // Defense in depth: the WHERE already holds only permitted values.
      .filter((r) => {
        if (!canViewPartnerWebhooks && r.sourceKind === 'webhook' && r.orgId === null) return false;
        if (auth.scope === 'system') return true;
        const p = permissionFromText(r.viewPermission);
        return !!perms && hasPermission(perms, p.resource, p.action);
      });
    const truncated = visibleRows.length > MAX_ROWS;
    const data = visibleRows
      .slice(0, MAX_ROWS)
      .map((r) => ({
        id: r.id,
        sourceKind: r.sourceKind,
        orgId: r.orgId,
        condition: r.condition,
        severity: r.severity,
        // A resolved incident is never observed again, so it keeps the text it was stored with.
        detail: r.sourceKind === 'backup_provider' ? shownSyncError(r.detail) : r.detail,
        displayName: r.displayName,
        fixHref: r.fixHref,
        remedy: remedyFor(r.condition),
        firstFailedAt: r.firstFailedAt,
        openedAt: r.openedAt,
        lastObservedAt: r.lastObservedAt,
        resolvedAt: r.resolvedAt,
        resolution: r.resolution,
      }));

    return c.json({ data, truncated });
  },
);

// W5: the customer-delivery setting (GET /settings, PUT /settings/partner,
// PUT /settings/orgs/:orgId). The incidents API itself stays GET-only.
registerConnectionHealthSettingsRoutes(connectionHealthRoutes);
