import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from '../../services/deviceGroupOwnership';
import { Hono, type Context } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { eq, and, sql, gte, lte, isNull, isNotNull, desc, inArray, or } from 'drizzle-orm';
import { db } from '../../db';
import { backupSlaConfigs, backupSlaEvents, backupJobs, recoveryReadiness, devices, deviceGroups } from '../../db/schema';
import { requireMfa, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { groupSiteAllowed } from '../../services/groupSiteAccess';
import { resolveScopedOrgId } from './helpers';
import { attachDeviceNames } from './deviceNames';
import { requireOrgReadOrOwnOrgRead } from '../../middleware/orgReadOrOwnOrgRead';
import { BACKUP_OWN_ORG_READ } from './ownOrgRead';
import { hasSlaTarget, slaScopeChanged, summarizeSlaCompliance, SLA_EMPTY_SCOPE_MESSAGE } from '../../services/backupSlaSummary';
import {
  slaConfigCreateSchema,
  slaConfigUpdateSchema,
  slaEventsQuerySchema,
} from './schemas';

import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
export const slaRoutes = new Hono();

const idParamSchema = z.object({ id: z.string().guid() });

async function resolveSiteAllowedDeviceIds(orgId: string, perms: UserPermissions | undefined): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(eq(devices.orgId, orgId));
  return orgDevices.filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId)).map((d) => d.id);
}

/**
 * The devices whose SLA events the reader may see; null for every device of the
 * organization. `auth.allowedSiteIds` comes first because the auth middleware
 * always fills it. The "Active breaches" tile and the event list both ask here,
 * so that the number and the rows behind it cannot drift apart.
 */
async function slaReader(c: Context, orgId: string) {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const siteCeiling = (c.get('auth') as AuthContext | undefined)?.allowedSiteIds ?? perms?.allowedSiteIds;
  const sitePerms = siteCeiling ? { ...(perms ?? {}), allowedSiteIds: siteCeiling } as UserPermissions : perms;
  const allowedDeviceIds = siteCeiling?.length === 0 ? [] : await resolveSiteAllowedDeviceIds(orgId, sitePerms);
  return { sitePerms, allowedDeviceIds };
}

/** Events may be unattributed (device_id NULL); those stay visible. */
const eventsOfDevices = (allowedDeviceIds: string[] | null) => allowedDeviceIds
  ? or(isNull(backupSlaEvents.deviceId), inArray(backupSlaEvents.deviceId, allowedDeviceIds))
  : undefined;

/**
 * What a site-restricted reader sees of each config's targets: only devices
 * inside its sites, and only groups it can reach under the group routes' rule
 * (groupSiteAllowed: an org-wide group or an id with no group row fails
 * closed) (#13578). Shared by the config list and the dashboard so the two
 * reads cannot drift (#13643).
 */
async function narrowSlaTargets<T extends { targetDevices: string[] | null; targetGroups: string[] | null }>(
  rows: T[],
  allowedDeviceIds: string[],
  perms: UserPermissions | undefined,
): Promise<T[]> {
  const allowed = new Set(allowedDeviceIds);
  const targetGroupIds = [...new Set(rows.flatMap((row) => row.targetGroups ?? []))];
  const groupRows = targetGroupIds.length === 0
    ? []
    : await db
      .select({ id: deviceGroups.id, siteId: deviceGroups.siteId })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, targetGroupIds));
  const reachableGroups = new Set(groupRows.filter((group) => groupSiteAllowed(group, perms)).map((group) => group.id));
  return rows.map((row) => ({
    ...row,
    targetDevices: (row.targetDevices ?? []).filter((id) => allowed.has(id)),
    targetGroups: (row.targetGroups ?? []).filter((id) => reachableGroups.has(id)),
  }));
}

// ── POST /configs — create SLA config ────────────────────────────────────────

slaRoutes.post(
  '/configs',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', slaConfigCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    // A backup SLA config is an org-wide governance object (it can target any
    // device or group in the org), so a caller carrying a site or exact-device
    // ceiling may not create, edit or delete one. Same gate as /backup/configs,
    // /backup/profiles and the configure_backup_sla AI tool.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const payload = c.req.valid('json');
    const partnerGroupIds = await findPartnerOwnedGroupIds(payload.targetGroups ?? []);
    if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const now = new Date();
    const [row] = await db
      .insert(backupSlaConfigs)
      .values({
        orgId,
        name: payload.name,
        rpoTargetMinutes: payload.rpoTargetMinutes,
        rtoTargetMinutes: payload.rtoTargetMinutes,
        ...(payload.seedOverdueGraceDays !== undefined ? { seedOverdueGraceDays: payload.seedOverdueGraceDays } : {}),
        targetDevices: payload.targetDevices ?? [],
        targetGroups: payload.targetGroups ?? [],
        alertOnBreach: payload.alertOnBreach ?? true,
        isActive: payload.isActive ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!row) {
      return c.json({ error: 'Failed to create SLA config' }, 500);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'backup.sla_config.create',
      resourceType: 'backup_sla_config',
      resourceId: row.id,
      resourceName: row.name,
      details: {
        rpoMinutes: row.rpoTargetMinutes,
        rtoMinutes: row.rtoTargetMinutes,
        seedOverdueGraceDays: row.seedOverdueGraceDays,
      },
    });

    return c.json({ data: row }, 201);
  }
);

// ── GET /configs — list SLA configs ──────────────────────────────────────────

slaRoutes.get('/configs', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const rows = await db
    .select()
    .from(backupSlaConfigs)
    .where(eq(backupSlaConfigs.orgId, orgId))
    .orderBy(desc(backupSlaConfigs.createdAt));

  // A config is org-wide governance and stays readable in full, except what it
  // targets: a site-restricted reader sees only the devices inside its sites and
  // only the groups it can reach under the group routes' rule (groupSiteAllowed:
  // an org-wide group or an id with no group row fails closed) (#13578). It
  // cannot write a config covering other sites (the ceiling gate on
  // POST/PATCH/DELETE), so this narrowed list never round-trips into a save.
  const perms = c.get('permissions') as UserPermissions | undefined;
  const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, perms);
  if (allowedDeviceIds) {
    return c.json({ data: await narrowSlaTargets(rows, allowedDeviceIds, perms), canWrite: canMutateOrgWideGovernance(auth) });
  }

  return c.json({ data: rows, canWrite: canMutateOrgWideGovernance(auth) });
});

// ── PATCH /configs/:id — update SLA config ───────────────────────────────────

slaRoutes.patch(
  '/configs/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', slaConfigUpdateSchema),
  async (c) => {
    const auth = c.get('auth');
    // A backup SLA config is an org-wide governance object (it can target any
    // device or group in the org), so a caller carrying a site or exact-device
    // ceiling may not create, edit or delete one. Same gate as /backup/configs,
    // /backup/profiles and the configure_backup_sla AI tool.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const payload = c.req.valid('json');
    const partnerGroupIds = await findPartnerOwnedGroupIds(payload.targetGroups ?? []);
    if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    const managedOrg = await managedOrgRefusal(orgId);
    if (managedOrg) return c.json(managedOrg, 409);

    const { id } = c.req.valid('param');

    const [existing] = await db
      .select()
      .from(backupSlaConfigs)
      .where(and(eq(backupSlaConfigs.id, id), eq(backupSlaConfigs.orgId, orgId)))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'SLA config not found' }, 404);
    }

    // The refusal applies to the scope the row would END UP with, so a partial
    // PATCH (clear devices, keep groups) is judged against the stored value.
    // A PATCH that does not touch targets is never refused: legacy empty-scope
    // rows stay editable (rename, deactivate) and are not mutated.
    if (payload.targetDevices !== undefined || payload.targetGroups !== undefined) {
      const nextDevices = payload.targetDevices ?? existing.targetDevices;
      const nextGroups = payload.targetGroups ?? existing.targetGroups;
      if (!hasSlaTarget(nextDevices, nextGroups)) {
        return c.json({ error: SLA_EMPTY_SCOPE_MESSAGE }, 400);
      }
    }

    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    if (payload.name !== undefined) updateData.name = payload.name;
    if (payload.rpoTargetMinutes !== undefined) updateData.rpoTargetMinutes = payload.rpoTargetMinutes;
    if (payload.rtoTargetMinutes !== undefined) updateData.rtoTargetMinutes = payload.rtoTargetMinutes;
    if (payload.seedOverdueGraceDays !== undefined) updateData.seedOverdueGraceDays = payload.seedOverdueGraceDays;
    if (payload.targetDevices !== undefined) updateData.targetDevices = payload.targetDevices;
    if (payload.targetGroups !== undefined) updateData.targetGroups = payload.targetGroups;
    // A changed scope has not been evaluated yet: read as not measured until the worker re-checks it.
    if (slaScopeChanged(existing, payload.targetDevices ?? existing.targetDevices, payload.targetGroups ?? existing.targetGroups)) {
      updateData.lastEvaluatedAt = null;
    }
    if (payload.alertOnBreach !== undefined) updateData.alertOnBreach = payload.alertOnBreach;
    if (payload.isActive !== undefined) updateData.isActive = payload.isActive;

    const [updated] = await db
      .update(backupSlaConfigs)
      .set(updateData)
      .where(and(eq(backupSlaConfigs.id, id), eq(backupSlaConfigs.orgId, orgId)))
      .returning();

    writeRouteAudit(c, {
      orgId,
      action: 'backup.sla_config.update',
      resourceType: 'backup_sla_config',
      resourceId: id,
      details: payload,
    });

    return c.json({ data: updated });
  }
);

// ── DELETE /configs/:id — delete SLA config ──────────────────────────────────

slaRoutes.delete(
  '/configs/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    // A backup SLA config is an org-wide governance object (it can target any
    // device or group in the org), so a caller carrying a site or exact-device
    // ceiling may not create, edit or delete one. Same gate as /backup/configs,
    // /backup/profiles and the configure_backup_sla AI tool.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { id } = c.req.valid('param');

    const [existing] = await db
      .select({ id: backupSlaConfigs.id })
      .from(backupSlaConfigs)
      .where(and(eq(backupSlaConfigs.id, id), eq(backupSlaConfigs.orgId, orgId)))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'SLA config not found' }, 404);
    }

    // Delete related events first
    await db
      .delete(backupSlaEvents)
      .where(eq(backupSlaEvents.slaConfigId, id));

    await db
      .delete(backupSlaConfigs)
      .where(and(eq(backupSlaConfigs.id, id), eq(backupSlaConfigs.orgId, orgId)));

    writeRouteAudit(c, {
      orgId,
      action: 'backup.sla_config.delete',
      resourceType: 'backup_sla_config',
      resourceId: id,
    });

    return c.json({ success: true });
  }
);

// ── GET /events — list SLA breach events ─────────────────────────────────────

slaRoutes.get(
  '/events',
  requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ),
  zValidator('query', slaEventsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const query = c.req.valid('query');
    const { limit, offset } = query;
    const { allowedDeviceIds } = await slaReader(c, orgId);
    if (query.deviceId && allowedDeviceIds && !allowedDeviceIds.includes(query.deviceId)) {
      return c.json({ error: 'Device not found or access denied' }, 403);
    }
    // The sign for the page that this server knows the filter: one that does not gives every event.
    const applied = query.state && { state: query.state };
    // "Active breaches" is 0 for a reader without any device, so its list is empty.
    if (query.state === 'open' && allowedDeviceIds?.length === 0) {
      return c.json({ data: [], pagination: { limit, offset, count: 0, total: 0 }, ...applied });
    }
    const conditions = [eq(backupSlaEvents.orgId, orgId)];

    if (query.configId) {
      conditions.push(eq(backupSlaEvents.slaConfigId, query.configId));
    }
    if (query.deviceId) {
      conditions.push(eq(backupSlaEvents.deviceId, query.deviceId));
    }
    const ofReader = eventsOfDevices(allowedDeviceIds);
    if (ofReader) conditions.push(ofReader);
    if (query.eventType) {
      conditions.push(eq(backupSlaEvents.eventType, query.eventType));
    }
    if (query.state) {
      conditions.push((query.state === 'open' ? isNull : isNotNull)(backupSlaEvents.resolvedAt));
    }
    if (query.from) {
      const fromDate = new Date(query.from);
      if (!Number.isNaN(fromDate.getTime())) {
        conditions.push(gte(backupSlaEvents.detectedAt, fromDate));
      }
    }
    if (query.to) {
      const toDate = new Date(query.to);
      if (!Number.isNaN(toDate.getTime())) {
        conditions.push(lte(backupSlaEvents.detectedAt, toDate));
      }
    }

    const listed = and(...conditions);

    const rows = await db
      .select()
      .from(backupSlaEvents)
      .where(listed)
      // One check writes many events with the same time: the id keeps the pages apart.
      .orderBy(desc(backupSlaEvents.detectedAt), desc(backupSlaEvents.id))
      .limit(limit)
      .offset(offset);
    const [counted] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(backupSlaEvents)
      .where(listed);

    return c.json({
      data: await attachDeviceNames(orgId, rows),
      pagination: { limit, offset, count: rows.length, total: counted?.total ?? rows.length },
      ...applied,
    });
  }
);

// ── GET /dashboard — compliance dashboard ────────────────────────────────────

/**
 * Dashboard payload for a caller who can see no device. `null` rather than
 * `100`/`0` for the derived figures: a reader with an empty site ceiling has
 * not observed a compliant fleet, and a hard number would be a false
 * assurance about devices they cannot see.
 */
function emptySlaDashboard() {
  return {
    activeConfigs: 0,
    measuredConfigs: 0,
    unscopedConfigs: 0,
    unevaluatedConfigs: 0,
    compliancePercent: null,
    compliantConfigs: 0,
    activeBreaches: 0,
    totalEventsLast30d: 0,
    avgRpoMinutes: null,
    avgRtoMinutes: null,
  };
}

slaRoutes.get('/dashboard', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  // Site axis. Without this the device-scoped aggregates below (breach count,
  // 30-day event count, RPO/RTO averages) report org-wide figures to a
  // site-restricted tech — the same gap already closed on /backup/health.
  const { sitePerms, allowedDeviceIds } = await slaReader(c, orgId);
  if (allowedDeviceIds?.length === 0) {
    return c.json({ data: emptySlaDashboard() });
  }

  // recovery_readiness is always per-device, so it takes a plain membership test.
  const eventSiteCondition = eventsOfDevices(allowedDeviceIds);
  const readinessSiteCondition = allowedDeviceIds
    ? inArray(recoveryReadiness.deviceId, allowedDeviceIds)
    : undefined;

  const [activeConfigRows, activeBreaches, totalEvents, avgReadiness, breachedConfigRows] = await Promise.all([
    // Active SLA configs with their scope: a config that targets nothing
    // measures nothing and must not count as compliant (#12335).
    db
      .select({
        id: backupSlaConfigs.id,
        targetDevices: backupSlaConfigs.targetDevices,
        targetGroups: backupSlaConfigs.targetGroups,
        lastEvaluatedAt: backupSlaConfigs.lastEvaluatedAt,
      })
      .from(backupSlaConfigs)
      .where(and(eq(backupSlaConfigs.orgId, orgId), eq(backupSlaConfigs.isActive, true))),

    // Active breaches (unresolved events)
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(backupSlaEvents)
      .where(and(eq(backupSlaEvents.orgId, orgId), isNull(backupSlaEvents.resolvedAt), eventSiteCondition))
      .then((r) => r[0]?.count ?? 0),

    // Total events in last 30 days
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(backupSlaEvents)
      .where(
        and(
          eq(backupSlaEvents.orgId, orgId),
          gte(backupSlaEvents.detectedAt, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)),
          eventSiteCondition
        )
      )
      .then((r) => r[0]?.count ?? 0),

    // Average RPO/RTO from recovery readiness. No rows -> NULL, never 0.
    db
      .select({
        avgRpo: sql<number | null>`round(avg(${recoveryReadiness.estimatedRpoMinutes}))::int`,
        avgRto: sql<number | null>`round(avg(${recoveryReadiness.estimatedRtoMinutes}))::int`,
      })
      .from(recoveryReadiness)
      .where(and(eq(recoveryReadiness.orgId, orgId), readinessSiteCondition))
      .then((r) => r[0] ?? { avgRpo: null, avgRto: null }),

    // Configs that currently have an unresolved breach.
    db
      .selectDistinct({ slaConfigId: backupSlaEvents.slaConfigId })
      .from(backupSlaEvents)
      .where(and(eq(backupSlaEvents.orgId, orgId), isNull(backupSlaEvents.resolvedAt), eventSiteCondition)),
  ]);

  // A site-restricted reader is judged on its own sites: a config counts only
  // if it targets something the reader can see. Breaches are already
  // site-filtered above. A config that targets nothing at all stays counted
  // as unscoped: that is a misconfiguration, not another site's devices.
  const scopedConfigRows = allowedDeviceIds
    ? (await narrowSlaTargets(activeConfigRows, allowedDeviceIds, sitePerms)).filter((row, i) =>
      hasSlaTarget(row.targetDevices, row.targetGroups)
      || !hasSlaTarget(activeConfigRows[i]!.targetDevices, activeConfigRows[i]!.targetGroups))
    : activeConfigRows;
  const summary = summarizeSlaCompliance(
    scopedConfigRows,
    breachedConfigRows.map((r) => r.slaConfigId).filter((id): id is string => typeof id === 'string'),
  );
  // RPO/RTO averages come from recovery_readiness, which is org/device wide,
  // not per SLA. With no measured config they are not an SLA result.
  const hasMeasurement = summary.measuredConfigs > 0;

  return c.json({
    data: {
      activeConfigs: summary.activeConfigs,
      measuredConfigs: summary.measuredConfigs,
      unscopedConfigs: summary.unscopedConfigs,
      unevaluatedConfigs: summary.unevaluatedConfigs,
      compliancePercent: summary.compliancePercent,
      compliantConfigs: summary.compliantConfigs,
      activeBreaches,
      totalEventsLast30d: totalEvents,
      avgRpoMinutes: hasMeasurement ? (avgReadiness.avgRpo ?? null) : null,
      avgRtoMinutes: hasMeasurement ? (avgReadiness.avgRto ?? null) : null,
    },
  });
});
