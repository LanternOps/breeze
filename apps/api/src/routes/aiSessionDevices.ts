/**
 * Device names of the caller's own past conversations. `ai_sessions:use` does
 * not cover them: a name is read, and sent, only for a caller who may read
 * devices and may see that device by organization and site.
 */
import { and, inArray } from 'drizzle-orm';
import { db } from '../db';
import { devices } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';

export async function withDeviceNames<T extends { orgId: string; deviceId: string | null }>(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  sessions: readonly T[],
): Promise<Array<T & { deviceName: string | null }>> {
  const ids = [...new Set(sessions.flatMap((session) => session.deviceId ?? []))];
  const mayRead = !!permissions && hasPermission(permissions, PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
  const rows = ids.length === 0 || !mayRead ? [] : await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      siteId: devices.siteId,
      hostname: devices.hostname,
      displayName: devices.displayName,
    })
    .from(devices)
    .where(and(inArray(devices.id, ids), auth.orgCondition(devices.orgId)));
  const visible = new Map(rows
    .filter((row) => auth.canAccessSite?.(row.siteId) ?? true)
    .filter((row) => !auth.allowedDeviceIds || auth.allowedDeviceIds.includes(row.id))
    .map((row) => [row.id, row]));
  return sessions.map((session) => {
    const device = session.deviceId ? visible.get(session.deviceId) : undefined;
    // The conversation's own organization: a device that moved is not named.
    const deviceName = device && device.orgId === session.orgId ? device.displayName || device.hostname : null;
    return { ...session, deviceName };
  });
}
