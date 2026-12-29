import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { agentSupportsPatchOutcomes, PATCH_OUTCOME_MIN_AGENT_VERSION } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { runAfterDbContextCommit } from '../../db';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { queueCommandForExecution } from '../../services/commandQueue';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  dismissBrokenInstall,
  findUnfinishedAppCommand,
  listBrokenInstallsForDevice,
  loadBrokenInstallForDevice,
  type BrokenInstallRecord,
} from '../../services/patchOutcomes/brokenInstalls';
import { resolveAppMissingAlert } from '../../services/patchOutcomes/alerts';
import { heldVersionsOf, loadHeldVersions } from '../../services/patchHolds/resolver';

/**
 * A device's broken installs (#14129, plan W2a Task 9): apps a winget update left missing.
 *
 *  - GET  /devices/:id/broken-installs                      list (open, and closed in the last 7 days)
 *  - POST /devices/:id/broken-installs/:recordId/repair     queue `repair_package` (MFA, audited)
 *  - POST /devices/:id/broken-installs/:recordId/recheck    queue `verify_packages` (MFA, audited)
 *  - POST /devices/:id/broken-installs/:recordId/dismiss    close the record (audited)
 *
 * The device is authorized first (org and site). A record is then loaded only with
 * `id = :recordId AND device_id = :id`; any other record is a 404, so a record id never reaches a
 * device the caller was not authorized for. Commands are always queued for the authorized device,
 * never for one read from the record. Re-check takes the same step-up as Repair: a verify can settle
 * an install snapshot and run a restore install on the device. Both are re-checked at delivery
 * (`deviceActionCommandRevalidation.ts`).
 */
export const brokenInstallsRoutes = new Hono();

brokenInstallsRoutes.use('*', authMiddleware);

const deviceParams = z.object({ id: z.string().guid() });
const recordParams = z.object({ id: z.string().guid(), recordId: z.string().guid() });
const repairBody = z.object({ target: z.enum(['previous', 'latest']) }).strict();

const NOT_FOUND = { error: 'Broken install not found' } as const;

function view(r: BrokenInstallRecord) {
  return {
    id: r.id,
    provider: r.source,
    packageId: r.packageId,
    /** The app's name when the record opened (#14618); null when nothing named it. */
    displayName: r.displayName,
    status: r.status,
    fromVersion: r.fromVersion,
    failedVersion: r.failedVersion,
    restoreResult: r.restoreResult,
    openedAt: r.openedAt,
    closedAt: r.closedAt,
    lastVerifiedAt: r.lastVerifiedAt,
    nextVerifyAt: r.nextVerifyAt,
    alertId: r.alertId,
  };
}

type AuthorizedDevice = Exclude<Awaited<ReturnType<typeof getDeviceWithOrgAndSiteCheck>>, null | typeof SITE_ACCESS_DENIED>;

/** The authorized device, or the response that refuses it. */
async function authorizeDevice(c: Context, deviceId: string): Promise<AuthorizedDevice | Response> {
  const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, c.get('auth'));
  if (device === SITE_ACCESS_DENIED) return c.json({ error: 'Access to this site denied' }, 403);
  if (!device) return c.json({ error: 'Device not found' }, 404);
  return device;
}

/** The authorized device and its record, or the response that refuses them. */
async function authorizeRecord(
  c: Context,
  params: { id: string; recordId: string },
): Promise<{ device: AuthorizedDevice; record: BrokenInstallRecord } | Response> {
  const device = await authorizeDevice(c, params.id);
  if (device instanceof Response) return device;
  const record = await loadBrokenInstallForDevice(params.recordId, device.id);
  if (!record) return c.json(NOT_FOUND, 404);
  return { device, record };
}

/** Repair and Re-check act on an open record of an agent that can verify, once at a time per app. */
async function refuseAction(
  c: Context, device: AuthorizedDevice, record: BrokenInstallRecord, action: 'repair' | 'recheck',
): Promise<Response | null> {
  if (record.status !== 'open') {
    return c.json({ error: 'This broken install is already closed', code: 'not_open', status: record.status }, 409);
  }
  if (!agentSupportsPatchOutcomes(device.agentVersion)) {
    return c.json({
      error: 'This device\'s agent cannot repair or re-check apps. Update the agent first.',
      code: 'agent_too_old',
      agentVersion: device.agentVersion ?? null,
      minAgentVersion: PATCH_OUTCOME_MIN_AGENT_VERSION,
    }, 409);
  }
  const unfinished = await findUnfinishedAppCommand(device.id, { provider: record.source, packageId: record.packageId }, action);
  if (unfinished) {
    return c.json({
      error: 'An earlier reinstall or re-check of this app has not finished on this device yet.',
      code: 'already_queued',
      commandId: unfinished,
    }, 409);
  }
  return null;
}

brokenInstallsRoutes.get(
  '/:id/broken-installs',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', deviceParams),
  async (c) => {
    const device = await authorizeDevice(c, c.req.valid('param').id);
    if (device instanceof Response) return device;
    const records = await listBrokenInstallsForDevice(device.id);
    return c.json({ data: records.map(view) });
  },
);

brokenInstallsRoutes.post(
  '/:id/broken-installs/:recordId/repair',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', recordParams),
  zValidator('json', repairBody),
  async (c) => {
    const auth = c.get('auth');
    const found = await authorizeRecord(c, c.req.valid('param'));
    if (found instanceof Response) return found;
    const { device, record } = found;
    const refused = await refuseAction(c, device, record, 'repair');
    if (refused) return refused;

    const { target } = c.req.valid('json');
    if (target === 'previous' && !record.fromVersion) {
      return c.json({
        error: 'The version this device had before the update is not known, so it cannot be put back. Install the latest version instead.',
        code: 'previous_version_unknown',
      }, 409);
    }

    // #14133: the package's held versions ride on the command (contract C1); the agent's
    // RepairPackage skips a held named version, a held offered "latest", and "latest" with holds
    // and no readable offer. Outside a ring, automatic holds count (spec §8.5). A resolver error
    // throws: no repair goes out unchecked.
    const key = { provider: record.source, packageId: record.packageId };
    const heldVersions = heldVersionsOf(await loadHeldVersions(device.orgId, [key]), key).map((h) => h.version);
    const payload: Record<string, unknown> = {
      outcomeVerification: 1,
      provider: record.source,
      packageId: record.packageId,
      ...(target === 'previous' ? { version: record.fromVersion } : {}),
      ...(heldVersions.length > 0 ? { heldVersions } : {}),
    };
    const queued = await queueCommandForExecution(device.id, 'repair_package', payload, {
      userId: auth.user.id,
      preferHeartbeat: false,
    });
    if (!queued.command || queued.refusal) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      // Nothing will run (not queued, or cancelled before delivery): the code tells it from a 503 that may
      // have come after the command was queued.
      return c.json({ error: queued.error || 'Failed to queue the repair', code: queued.refusal ?? 'not_queued' }, 503);
    }

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.patch.repair.queue',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: {
        brokenInstallId: record.id,
        provider: record.source,
        packageId: record.packageId,
        target,
        version: target === 'previous' ? record.fromVersion : null,
        commandId: queued.command.id,
        commandStatus: queued.command.status,
      },
    });
    return c.json({ success: true, commandId: queued.command.id, commandStatus: queued.command.status });
  },
);

brokenInstallsRoutes.post(
  '/:id/broken-installs/:recordId/recheck',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', recordParams),
  async (c) => {
    const auth = c.get('auth');
    const found = await authorizeRecord(c, c.req.valid('param'));
    if (found instanceof Response) return found;
    const { device, record } = found;
    const refused = await refuseAction(c, device, record, 'recheck');
    if (refused) return refused;

    const queued = await queueCommandForExecution(device.id, 'verify_packages', {
      outcomeVerification: 1,
      packages: [{ provider: record.source, packageId: record.packageId }],
    }, {
      userId: auth.user.id,
      preferHeartbeat: false,
    });
    if (!queued.command || queued.refusal) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      // Nothing will run (not queued, or cancelled before delivery): the code tells it from a 503 that may
      // have come after the command was queued.
      return c.json({ error: queued.error || 'Failed to queue the re-check', code: queued.refusal ?? 'not_queued' }, 503);
    }

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.patch.recheck.queue',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: {
        brokenInstallId: record.id,
        provider: record.source,
        packageId: record.packageId,
        commandId: queued.command.id,
        commandStatus: queued.command.status,
      },
    });
    return c.json({ success: true, commandId: queued.command.id, commandStatus: queued.command.status });
  },
);

brokenInstallsRoutes.post(
  '/:id/broken-installs/:recordId/dismiss',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  zValidator('param', recordParams),
  async (c) => {
    const auth = c.get('auth');
    const found = await authorizeRecord(c, c.req.valid('param'));
    if (found instanceof Response) return found;
    const { device, record } = found;

    const dismissed = await dismissBrokenInstall(record.id, device.id, auth.user.id);
    if (!dismissed) {
      return c.json({ error: 'This broken install is already closed', code: 'not_open', status: record.status }, 409);
    }
    // After commit: a dismiss that rolls back keeps its alert. Never throws; a failed resolve is
    // retried by the broken-install sweep.
    runAfterDbContextCommit('brokenInstall.dismiss.resolveAlert', () =>
      resolveAppMissingAlert({ recordId: record.id, note: 'Dismissed: the app is not needed on this device' }));

    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.patch.broken_install.dismiss',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: { brokenInstallId: record.id, provider: record.source, packageId: record.packageId },
    });
    return c.json({ success: true });
  },
);
