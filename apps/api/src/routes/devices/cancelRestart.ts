import { Hono } from 'hono';
import { runAfterDbContextCommit } from '../../db';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { CommandTypes } from '../../services/commandTypes';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { trustDenyBody, type TrustDenyCode } from '../../services/partnerTrust';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { canAccessDeviceSite, getDeviceWithOrgCheck } from './helpers';

export const cancelRestartRoutes = new Hono();

cancelRestartRoutes.use('*', authMiddleware);

/**
 * POST /devices/:id/cancel-restart: cancel the restart that is booked on the
 * device (#12848). Same permission and MFA as sending a reboot.
 *
 * Only a device that is online now: a cancel that waited for an offline device
 * could stop another restart, booked later. That can still happen when the
 * connection drops right after the check: the command then stays queued, and the
 * device can take it when it is back. The stored `reboot_scheduled_at` is
 * not checked, because it is as old as the last heartbeat; the agent answers a
 * cancel with nothing to cancel as a success (`cancelled: false`). The badge
 * goes when the device next reports that nothing is booked.
 */
cancelRestartRoutes.post(
  '/:id/cancel-restart',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const device = await getDeviceWithOrgCheck(c.req.param('id')!, auth);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const res = await dispatchDeviceCommand({
      deviceId: device.id,
      type: CommandTypes.CANCEL_REBOOT,
      payload: {},
      userId: auth.user.id,
      deferDelivery: true,
      offlinePolicy: { kind: 'reject' },
    });
    if (!res.ok) {
      switch (res.code) {
        case 'device_offline':
          return c.json({ error: 'The device is not online, so its restart cannot be cancelled now.', code: 'DEVICE_OFFLINE' }, 409);
        case 'device_decommissioned':
          return c.json({ error: 'Cannot send commands to a decommissioned device' }, 400);
        case 'device_not_found':
          return c.json({ error: 'Device not found' }, 404);
        case 'device_pending_assignment':
          return c.json({ error: res.error, code: res.code }, 409);
        case 'tenant_inactive':
          return c.json({ error: res.error, code: 'TENANT_INACTIVE' }, 409);
        case 'trust_denied':
          if (res.trust) {
            return c.json(trustDenyBody({
              allow: false, code: res.error as TrustDenyCode, capability: 'device_execute', reason: res.trust.reason,
            }, false), 403);
          }
      }
      return c.json({ error: res.error }, 500);
    }

    const { command, deliver } = res;
    writeRouteAudit(c, {
      orgId: device.orgId,
      action: `agent.command.${CommandTypes.CANCEL_REBOOT}`,
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: {
        commandId: command.id,
        type: CommandTypes.CANCEL_REBOOT,
        rebootScheduledAt: device.rebootScheduledAt?.toISOString() ?? null,
        rebootSource: device.rebootSource ?? null,
      },
    });
    if (deliver) {
      runAfterDbContextCommit('devices.cancelRestart.deliver', async () => {
        await deliver();
      });
    }
    return c.json({ id: command.id, deviceId: command.deviceId, type: command.type, status: command.status, createdAt: command.createdAt, delivery: res.delivery, deliverBy: res.deliverBy }, 201);
  },
);
