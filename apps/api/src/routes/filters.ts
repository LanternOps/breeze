/**
 * `/filters`: the ad-hoc device filter preview, `POST /preview`. A set of
 * devices to keep is a device group (`/groups`); the saved filter routes that
 * were here went with their table (#13195), and their paths answer 404.
 */
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { filterConditionGroupSchema } from '@breeze/shared/validators';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { evaluateFilter, evaluateFilterWithPreview, FilterQueryTimeoutError, FilterValueError, FilterConditionGroup } from '../services/filterEngine';
import { checkRequestRule } from '../services/requestRule';
import { FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS, reportFilterPreviewTimeout } from '../services/filterPreviewTimeout';
import { writeRouteAudit } from '../services/auditEvents';
import { PERMISSIONS } from '../services/permissions';

export const filterRoutes = new Hono();
const requireFilterRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);

filterRoutes.use('*', authMiddleware);

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  return true;
}

async function getOrgIdsForAuth(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds'>
): Promise<string[] | null> {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return null;
    return [auth.orgId];
  }

  if (auth.scope === 'partner') {
    return auth.accessibleOrgIds ?? [];
  }

  return null;
}

// POST /preview - Ad-hoc filter preview. Its audit rows keep the resource type
// `saved_filter`, which stored rows and their label use.
filterRoutes.post(
  '/preview',
  requireScope('organization', 'partner', 'system'),
  requireFilterRead,
  zValidator('json', z.object({
    conditions: filterConditionGroupSchema,
    limit: z.number().int().positive().max(100).optional(),
    // idsOnly mode returns ALL matching device ids (uncapped, ids only — no
    // per-device objects). Used by the device list/grid so an advanced filter
    // matching >100 devices doesn't silently hide rows (the preview cap is a
    // UI nicety for the filter builder footer, not a result-set bound).
    idsOnly: z.boolean().optional(),
    // Leave out removed (decommissioned) devices. The dynamic-group builder
    // sets it so its preview matches what membership evaluation will
    // materialize (#9933); the device list, whose "show removed" view needs
    // them, leaves it unset.
    excludeDecommissioned: z.boolean().optional()
  })),
  async (c) => {
    const auth = c.get('auth');
    const { conditions: sent, limit, idsOnly, excludeDecommissioned } = c.req.valid('json');

    // Checked in full as sent, up front, so an unknown field, an over-long
    // `matches` pattern (issue #1044, item 3) or a value its column cannot
    // read (#14387) returns a clean 400; the form returned is what runs.
    const checked = checkRequestRule(sent as unknown as FilterConditionGroup);
    if (!checked.ok) {
      return c.json({ error: 'Invalid filter', details: checked.errors }, 400);
    }
    const conditions = checked.filter;

    // Honor a pinned ?orgId= (the web client injects the current org-scope
    // selection via fetchWithAuth). Without it the preview spans every
    // accessible org, which over-counts when a partner user is scoped to a
    // single org — the count then disagrees with the org-scoped device list.
    const pinnedOrgId = c.req.query('orgId');
    let orgIds: string[] | null;
    if (pinnedOrgId) {
      if (!(await ensureOrgAccess(pinnedOrgId, auth))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      orgIds = [pinnedOrgId];
    } else {
      orgIds = await getOrgIdsForAuth(auth);
    }
    if (!orgIds || orgIds.length === 0) {
      if (idsOnly) {
        return c.json({ data: { totalCount: 0, deviceIds: [], evaluatedAt: new Date().toISOString() } });
      }
      return c.json({ data: { totalCount: 0, devices: [], evaluatedAt: new Date().toISOString() } });
    }

    // idsOnly: skip the preview/enrichment path entirely and return the full
    // matching id set. evaluateFilter applies no row limit, so the per-org
    // previewLimit cap never truncates this path.
    if (idsOnly) {
      const deviceIds: string[] = [];
      let evaluatingOrgId: string | null = null;
      try {
        for (const orgId of orgIds) {
          evaluatingOrgId = orgId;
          const result = await evaluateFilter(
            conditions,
            { orgId, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned }
          );
          deviceIds.push(...result.deviceIds);
        }
      } catch (error) {
        // The engine refuses the value before any statement runs (#14387).
        if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter', details: [error.message] }, 400);
        if (!(error instanceof FilterQueryTimeoutError)) throw error;
        reportFilterPreviewTimeout(evaluatingOrgId);
        return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
      }

      writeRouteAudit(c, {
        orgId: auth.orgId ?? (orgIds.length === 1 ? orgIds[0] : null),
        action: 'filter.preview',
        resourceType: 'saved_filter',
        details: {
          orgCount: orgIds.length,
          totalCount: deviceIds.length,
          idsOnly: true
        }
      });

      return c.json({
        data: {
          totalCount: deviceIds.length,
          deviceIds,
          evaluatedAt: new Date().toISOString()
        }
      });
    }

    // Evaluate filter across all orgs the user has access to
    const allDevices: Array<{ id: string; hostname: string; displayName: string | null; osType: string; status: string; lastSeenAt: Date | null }> = [];
    let totalCount = 0;

    let evaluatingOrgId: string | null = null;
    try {
      for (const orgId of orgIds) {
        evaluatingOrgId = orgId;
        const preview = await evaluateFilterWithPreview(
          conditions,
          { orgId, previewLimit: limit, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned }
        );
        totalCount += preview.totalCount;
        allDevices.push(...preview.devices);
      }
    } catch (error) {
      // The engine refuses the value before any statement runs (#14387).
      if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter', details: [error.message] }, 400);
      if (!(error instanceof FilterQueryTimeoutError)) throw error;
      reportFilterPreviewTimeout(evaluatingOrgId);
      return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
    }

    // Trim to limit after aggregating
    const trimmedDevices = allDevices.slice(0, limit ?? 10);

    writeRouteAudit(c, {
      orgId: auth.orgId ?? (orgIds.length === 1 ? orgIds[0] : null),
      action: 'filter.preview',
      resourceType: 'saved_filter',
      details: {
        orgCount: orgIds.length,
        totalCount,
        previewCount: trimmedDevices.length
      }
    });

    return c.json({
      data: {
        totalCount,
        devices: trimmedDevices.map((device) => ({
          id: device.id,
          hostname: device.hostname,
          displayName: device.displayName,
          osType: device.osType,
          status: device.status,
          lastSeenAt: device.lastSeenAt ? device.lastSeenAt.toISOString() : null
        })),
        evaluatedAt: new Date().toISOString()
      }
    });
  }
);
