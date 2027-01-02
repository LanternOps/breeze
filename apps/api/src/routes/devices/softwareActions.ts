import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requireMfa, requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { getDeviceWithOrgCheck, canAccessDeviceSite } from './helpers';
import { CommandTypes, queueCommandForExecution } from '../../services/commandQueue';
import { writeRouteAudit } from '../../services/auditEvents';
import { commandAuditDetails } from '../../services/commandAudit';
import { softwareActionPayloadSchema } from '../../services/softwareActionPayload';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import { checkSoftwareUpdateHolds } from '../../services/patchHolds/softwareUpdate';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_MESSAGE } from '../../services/softwareProtectedTitles';
import { jsonError } from '../../lib/jsonError';
import { z } from 'zod';
import { providerVersionSchema } from '@breeze/shared';
import { isPerUserSoftwareOnly, PER_USER_SOFTWARE_CODE, PER_USER_SOFTWARE_MESSAGE } from '../../services/softwareInventoryScope';

/**
 * The update body: the shared software action payload plus, for this route only, the held
 * versions the tech confirms for this one update (#14133, spec §8.2). The AI tool shares the base
 * schema and never confirms; the uninstall route does not accept it.
 */
const softwareUpdateBodySchema = softwareActionPayloadSchema.extend({
  confirmHeld: z.array(z.object({ version: providerVersionSchema }).strict()).max(50).optional(),
});

export const softwareActionsRoutes = new Hono();

softwareActionsRoutes.use('*', authMiddleware);


// POST /devices/:id/software/update — queue a software upgrade for the named package
softwareActionsRoutes.post(
  '/:id/software/update',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', softwareUpdateBodySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const { confirmHeld, ...data } = c.req.valid('json');

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (device.status === 'decommissioned') {
      return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
    }
    if (await isPerUserSoftwareOnly(deviceId, data.name)) {
      return jsonError(c, 409, PER_USER_SOFTWARE_CODE, PER_USER_SOFTWARE_MESSAGE);
    }
    // Version pinning is only honored by the agent's Windows update path
    // (winget --version). updateSoftwareMacOS/updateSoftwareLinux ignore the
    // version and always upgrade to the latest, so accepting a pin here would
    // silently violate the intended hold. Reject it up front instead. See #993.
    if (data.version && device.osType !== 'windows') {
      return c.json(
        {
          error: `Version pinning is only supported on Windows endpoints; this device runs ${device.osType}. Resubmit without a version to upgrade to the latest available.`,
        },
        422
      );
    }

    const payload: Record<string, unknown> = { name: data.name, source: 'device_software_tab' };
    if (data.version) payload.version = data.version;
    // packageId drives winget's `--id` upgrade and is meaningless to the macOS /
    // Linux agent paths (which upgrade by name). Forward it only on Windows so a
    // stray id can never reach a non-winget package manager — consistent with the
    // Windows-only version-pin gate above.
    if (data.packageId && device.osType === 'windows') payload.packageId = data.packageId;

    // #14133: a version held for the partner is not installed. Checked for the package id the
    // command carries. Any held version refuses the update, pinned or not: after a failed pinned
    // attempt the agent retries an unpinned `winget upgrade`, which installs whatever winget
    // offers. Confirming every held version (`confirmHeld`, audited below) is the only way through.
    const holds = await checkSoftwareUpdateHolds({
      orgId: device.orgId,
      packageId: typeof payload.packageId === 'string' ? payload.packageId : null,
      version: data.version ?? null,
      confirmedVersions: (confirmHeld ?? []).map((c) => c.version),
    });
    if (holds.refused) {
      return c.json({
        error: 'A version of this package is held',
        code: holds.refused.code,
        held: holds.refused.held,
      }, 409);
    }

    const queued = await queueCommandForExecution(deviceId, CommandTypes.SOFTWARE_UPDATE, payload, {
      userId: auth.user.id,
      preferHeartbeat: false,
    });

    if (!queued.command) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error || 'Failed to queue software_update command' }, 503);
    }

    const command = queued.command;
    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.software.update.queue',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname,
      details: {
        ...commandAuditDetails(command.id, CommandTypes.SOFTWARE_UPDATE, payload),
        softwareName: data.name,
        softwareVersion: data.version ?? null,
      },
    });
    if (holds.overridden.length > 0) {
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: 'device.software.update.held_override',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname,
        details: { commandId: command.id, packageId: payload.packageId, versions: holds.overridden },
      });
    }

    return c.json({
      success: true,
      commandId: command.id,
      commandStatus: command.status,
      name: data.name,
      version: data.version ?? null,
      action: 'update',
    });
  }
);

// POST /devices/:id/software/uninstall — queue a software uninstall for the named package
softwareActionsRoutes.post(
  '/:id/software/uninstall',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', softwareActionPayloadSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

    // The agent that would run the uninstall, and Breeze Assist, are never
    // removed (#8959). Refused before any read, so the answer does not depend
    // on the device.
    if (isProtectedSoftwareTitle(data.name)) {
      return jsonError(c, 400, 'SOFTWARE_REMOVAL_PROTECTED_TITLE', PROTECTED_SOFTWARE_TITLE_MESSAGE);
    }

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (device.status === 'decommissioned') {
      return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
    }
    if (await isPerUserSoftwareOnly(deviceId, data.name, data.version)) {
      return jsonError(c, 409, PER_USER_SOFTWARE_CODE, PER_USER_SOFTWARE_MESSAGE);
    }

    const payload: Record<string, unknown> = { name: data.name, source: 'device_software_tab' };
    if (data.version) payload.version = data.version;

    const queued = await queueCommandForExecution(deviceId, CommandTypes.SOFTWARE_UNINSTALL, payload, {
      userId: auth.user.id,
      preferHeartbeat: false,
    });

    if (!queued.command) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error || 'Failed to queue software_uninstall command' }, 503);
    }

    const command = queued.command;
    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'device.software.uninstall.queue',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname,
      details: {
        ...commandAuditDetails(command.id, CommandTypes.SOFTWARE_UNINSTALL, payload),
        softwareName: data.name,
        softwareVersion: data.version ?? null,
      },
    });

    return c.json({
      success: true,
      commandId: command.id,
      commandStatus: command.status,
      name: data.name,
      version: data.version ?? null,
      action: 'uninstall',
    });
  }
);
