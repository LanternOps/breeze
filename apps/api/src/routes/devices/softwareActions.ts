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

export const softwareActionsRoutes = new Hono();

softwareActionsRoutes.use('*', authMiddleware);


// POST /devices/:id/software/update — queue a software upgrade for the named package
softwareActionsRoutes.post(
  '/:id/software/update',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', softwareActionPayloadSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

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
