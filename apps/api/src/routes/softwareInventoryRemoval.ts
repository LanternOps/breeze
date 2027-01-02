/**
 * Remove a discovered application from devices (#8959 W3a), mounted at
 * `/software-inventory` BEFORE `softwareInventoryRoutes` (index.ts), so that
 * router's `/:name/...` routes and wildcard middleware never see these paths.
 *
 *   POST /remove/preview   devices.execute, no MFA (read-only)
 *   POST /remove           devices.execute + MFA
 *   POST /removals/stop    devices.execute + MFA
 *   GET  /removals         devices.read
 *
 * One title per request; at most SOFTWARE_REMOVAL_MAX_DEVICES devices per
 * request across all organizations; one run per organization. The remove
 * route takes the exact device ids the preview returned and never widens them.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { keepRemovingSchema, type KeepRemovingInput, type KeepRemovingResult } from '@breeze/shared';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { keepRemovingTitles, stopRemovingTitles, undoneWhenHeld, type KeepRemovingOutcome, type KeepRemovingParams } from '../services/softwareKeepRemoving';
import { resolveOrgId } from '../services/softwareInventoryPolicy';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import { hasPermission } from '../services/permissions';
import type { KeepRemovingStep } from '../services/softwareRemoval/run';
import {
  softwareRemovalListQuerySchema,
  softwareRemovalPreviewSchema,
  softwareRemovalRunSchema,
  softwareRemovalStopSchema,
  type SoftwareRemovalRunResult,
} from '@breeze/shared';
import { jsonError } from '../lib/jsonError';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { commandAuditDetails } from '../services/commandAudit';
import { CommandTypes } from '../services/commandQueue';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { buildRemovalPreview } from '../services/softwareRemoval/preview';
import { createRemovalRuns } from '../services/softwareRemoval/run';
import { narrowRemovalScopeToSite, resolveRemovalScope } from '../services/softwareRemoval/scope';
import { listRemovalRuns, stopRemovalRuns } from '../services/softwareRemoval/stop';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_MESSAGE } from '../services/softwareProtectedTitles';
import { softwareRemovalSummarySchema, type SoftwareRemovalSummaryResponse } from '@breeze/shared';
import { summarizeRemovals } from '../services/softwareRemoval/summary';

export const softwareInventoryRemovalRoutes = new Hono();

const requireDevicesExecute = requirePermission(
  PERMISSIONS.DEVICES_EXECUTE.resource,
  PERMISSIONS.DEVICES_EXECUTE.action,
);
const requireDevicesRead = requirePermission(
  PERMISSIONS.DEVICES_READ.resource,
  PERMISSIONS.DEVICES_READ.action,
);

const OUTSIDE_SITES_MESSAGE = 'One or more devices are outside the sites you can manage';

// Middleware is attached per route, never with `use('*')`: this router shares
// the `/software-inventory` prefix with softwareInventoryRoutes, and Hono
// flattens mounts, so a wildcard here would also run on that router's paths.
const base = [authMiddleware, requireScope('organization', 'partner', 'system')] as const;

// Read-only and arms nothing, like /software-policies/:id/remediate/preview,
// so no MFA. It takes devices.execute rather than read so a user who cannot
// run the removal is not shown its target list.
softwareInventoryRemovalRoutes.post(
  '/remove/preview',
  ...base,
  requireDevicesExecute,
  zValidator('json', softwareRemovalPreviewSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const input = c.req.valid('json');

    const resolved = resolveRemovalScope(auth, perms, input.orgId);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    let scope = resolved;
    let orgId = input.orgId;
    if (input.siteId) {
      const site = await narrowRemovalScopeToSite(resolved, auth, input.siteId, input.orgId);
      if ('error' in site) return jsonError(c, site.status, site.code, site.error);
      scope = site.scope;
      orgId = site.orgId;
    }

    const preview = await buildRemovalPreview({
      scope,
      title: { name: input.name, ...(input.vendor ? { vendor: input.vendor } : {}) },
      ...(orgId ? { orgId } : {}),
      ...(input.deviceIds ? { deviceIds: input.deviceIds } : {}),
    });
    return c.json(preview);
  },
);

softwareInventoryRemovalRoutes.post(
  '/remove',
  ...base,
  requireDevicesExecute,
  requireMfa(),
  zValidator('json', softwareRemovalRunSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const input = c.req.valid('json');

    // The agent that would carry out the removal, and Breeze Assist, are
    // never removed. Refused before any read or write.
    if (isProtectedSoftwareTitle(input.name)) {
      return jsonError(c, 400, 'SOFTWARE_REMOVAL_PROTECTED_TITLE', PROTECTED_SOFTWARE_TITLE_MESSAGE);
    }

    // Keep removing (#8959 W4a) also writes the organization's Default
    // Blocklist, so it needs what /keep-removing needs on top of this route's
    // gate: devices.write, organization-wide governance, one organization.
    let keepRemoving: KeepRemovingStep | undefined;
    let requestedOrgId = input.orgId;
    if (input.keepRemoving) {
      if (!perms || !hasPermission(perms, PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action)) {
        return c.json({ error: 'Keep removing also needs the devices.write permission' }, 403);
      }
      if (!canMutateOrgWideGovernance(auth)) {
        return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
      }
      const org = resolveOrgId(auth, input.orgId);
      if ('error' in org) return c.json({ error: org.error }, org.status);
      const managed = await managedOrgRefusal(org.orgId);
      if (managed) return c.json(managed, 409);
      requestedOrgId = org.orgId;
      keepRemoving = async () => {
        const outcome = await keepRemovingTitles({
          auth,
          orgId: org.orgId,
          titles: [{ name: input.name, vendor: input.vendor ?? null }],
          actorUserId: auth.user.id,
          audit: (event) => writeRouteAudit(c, event),
          confirm: input.confirm,
          deferFinish: true,
        });
        if (!outcome.ok) return outcome;
        if (!outcome.result.policyId) return { ok: false, status: 500, body: { error: 'The Default Blocklist was not written' } };
        return { ok: true, policyId: outcome.result.policyId, notes: { ...outcome.result, ...outcome.extras }, finish: outcome.finish };
      };
    }

    const resolved = resolveRemovalScope(auth, perms, requestedOrgId);
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    let scope = resolved;
    if (input.siteId) {
      // A posted device whose current site is another one is then outside the scope and refused.
      const site = await narrowRemovalScopeToSite(resolved, auth, input.siteId, requestedOrgId);
      if ('error' in site) return jsonError(c, site.status, site.code, site.error);
      scope = site.scope;
    }

    const title = { name: input.name, ...(input.vendor ? { vendor: input.vendor } : {}) };
    const remove = () => createRemovalRuns({
      scope,
      title,
      deviceIds: input.deviceIds,
      userId: auth.user.id,
      ...(keepRemoving ? { keepRemoving } : {}),
    });
    const result = keepRemoving ? await undoneWhenHeld(remove) : await remove();
    if (!result.ok) {
      if (result.reason === 'keep_removing_refused') return c.json(result.refusal.body, result.refusal.status);
      return result.reason === 'outside_sites'
        ? jsonError(c, 403, 'SOFTWARE_REMOVAL_OUTSIDE_SITES', OUTSIDE_SITES_MESSAGE)
        : jsonError(c, 409, 'SOFTWARE_REMOVAL_NOTHING_TO_REMOVE', 'None of the selected devices still has this application');
    }

    for (const run of result.runs) {
      writeRouteAudit(c, {
        orgId: run.orgId,
        action: 'software_inventory.remove',
        resourceType: 'software_removal_run',
        resourceId: run.runId,
        resourceName: input.name,
        details: {
          softwareName: input.name,
          vendor: input.vendor ?? null,
          requested: run.requested,
          queued: run.queued,
          skipped: run.skippedByReason,
          failed: run.failed,
          replacedWaiting: run.replaced,
          keepRemoving: input.keepRemoving === true,
          runId: run.runId,
        },
      });
      for (const command of run.commands) {
        writeRouteAudit(c, {
          orgId: run.orgId,
          action: 'device.software.uninstall.queue',
          resourceType: 'device',
          resourceId: command.deviceId,
          resourceName: command.hostname,
          details: {
            ...commandAuditDetails(command.commandId, CommandTypes.SOFTWARE_UNINSTALL, command.payload),
            softwareName: input.name,
            softwareVersion: command.version,
            removalRunId: run.runId,
          },
        });
      }
    }

    const body: SoftwareRemovalRunResult = {
      runs: result.runs.map((r) => ({ runId: r.runId, orgId: r.orgId, queued: r.queued, skipped: r.skipped, failed: r.failed, replaced: r.replaced })),
      dropped: result.dropped,
      ...(result.keepRemoving ? { keepRemoving: result.keepRemoving as unknown as KeepRemovingResult } : {}),
    };
    return c.json(body);
  },
);

softwareInventoryRemovalRoutes.post(
  '/removals/stop',
  ...base,
  requireDevicesExecute,
  requireMfa(),
  zValidator('json', softwareRemovalStopSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { runIds } = c.req.valid('json');

    const result = await stopRemovalRuns({
      auth,
      allowedSiteIds: perms?.allowedSiteIds ?? null,
      runIds,
      userId: auth.user.id,
    });
    if (!result.ok) {
      return result.reason === 'not_found'
        ? jsonError(c, 404, 'SOFTWARE_REMOVAL_RUN_NOT_FOUND', 'Removal not found')
        : jsonError(c, 403, 'SOFTWARE_REMOVAL_OUTSIDE_SITES', OUTSIDE_SITES_MESSAGE);
    }

    for (const run of result.runs) {
      writeRouteAudit(c, {
        orgId: run.orgId,
        action: 'software_inventory.remove.stop',
        resourceType: 'software_removal_run',
        resourceId: run.runId,
        resourceName: run.softwareName,
        details: { runId: run.runId, softwareName: run.softwareName, cancelled: run.cancelled, stopped: run.stopped },
      });
    }
    return c.json({ runs: result.runs.map((r) => ({ runId: r.runId, cancelled: r.cancelled, stopped: r.stopped })) });
  },
);

// ---------------------------------------------------------------------------
// Keep removing / stop removing (#8959 W4a)
//
//   POST /keep-removing    devices.write + devices.execute + MFA + org-wide governance
//   POST /stop-removing    devices.write + devices.execute + MFA + org-wide governance
//
// Both act on one organization's Default Blocklist, which governs every device
// it reaches, so a site-restricted caller cannot use them, and a caller who
// can reach several organizations names one.
// ---------------------------------------------------------------------------

const requireDevicesWrite = requirePermission(
  PERMISSIONS.DEVICES_WRITE.resource,
  PERMISSIONS.DEVICES_WRITE.action,
);

async function runKeepRemovingWrite(
  c: Context,
  input: KeepRemovingInput,
  write: (params: KeepRemovingParams) => Promise<KeepRemovingOutcome>,
): Promise<Response> {
  const auth = c.get('auth');
  if (!canMutateOrgWideGovernance(auth)) {
    return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
  }
  const org = resolveOrgId(auth, input.orgId);
  if ('error' in org) return c.json({ error: org.error }, org.status);
  const managed = await managedOrgRefusal(org.orgId);
  if (managed) return c.json(managed, 409);

  const outcome = await write({
    auth,
    orgId: org.orgId,
    titles: input.titles,
    actorUserId: auth.user.id,
    audit: (event) => writeRouteAudit(c, event),
    confirm: input.confirm,
  });
  if (!outcome.ok) return c.json(outcome.body, outcome.status);
  return c.json({ ...outcome.result, ...outcome.extras });
}

softwareInventoryRemovalRoutes.post(
  '/keep-removing',
  ...base,
  requireDevicesWrite,
  requireDevicesExecute,
  requireMfa(),
  zValidator('json', keepRemovingSchema),
  async (c) => runKeepRemovingWrite(c, c.req.valid('json'), keepRemovingTitles),
);

softwareInventoryRemovalRoutes.post(
  '/stop-removing',
  ...base,
  requireDevicesWrite,
  requireDevicesExecute,
  requireMfa(),
  zValidator('json', keepRemovingSchema),
  async (c) => runKeepRemovingWrite(c, c.req.valid('json'), stopRemovingTitles),
);

softwareInventoryRemovalRoutes.get(
  '/removals',
  ...base,
  requireDevicesRead,
  zValidator('query', softwareRemovalListQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    const data = await listRemovalRuns({
      auth,
      allowedSiteIds: perms?.allowedSiteIds ?? null,
      ...(query.orgId ? { orgId: query.orgId } : {}),
      title: { name: query.name, ...(query.vendor ? { vendor: query.vendor } : {}) },
    });
    return c.json({ data });
  },
);

// #8959 W3b: removal progress for one page of inventory titles (the row's
// status line). Read-only, so devices.read and no MFA; counts cover only the
// caller's sites (services/softwareRemoval/summary.ts).
softwareInventoryRemovalRoutes.post(
  '/removals/summary',
  ...base,
  requireDevicesRead,
  zValidator('json', softwareRemovalSummarySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const input = c.req.valid('json');
    if (input.orgId && !auth.canAccessOrg(input.orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    // Under a site, counts cover only devices whose current site is that one.
    let allowedSiteIds = perms?.allowedSiteIds ?? null;
    let orgId = input.orgId;
    if (input.siteId) {
      const resolved = resolveRemovalScope(auth, perms, input.orgId);
      if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
      const site = await narrowRemovalScopeToSite(resolved, auth, input.siteId, input.orgId);
      if ('error' in site) return jsonError(c, site.status, site.code, site.error);
      allowedSiteIds = site.scope.allowedSiteIds;
      orgId = site.orgId;
    }
    const data = await summarizeRemovals({
      auth,
      allowedSiteIds,
      ...(orgId ? { orgId } : {}),
      titles: input.titles.map((t) => ({ name: t.name, ...(t.vendor ? { vendor: t.vendor } : {}) })),
    });
    // The check /keep-removing and /stop-removing make, so the row actions can hide what would be refused.
    const body: SoftwareRemovalSummaryResponse = { data, keepRemovingAllowed: canMutateOrgWideGovernance(auth) };
    return c.json(body);
  },
);
