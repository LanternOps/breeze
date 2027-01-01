import { coreRequest } from './api';

/**
 * Whether the signed-in person may resolve an alert (`alerts:write`). For what
 * the screen offers only: the server checks it again on every request. Rejects
 * when it could not be read, because that is not a "no".
 */
export async function getAlertWritePermission(): Promise<boolean> {
  const profile = await coreRequest<{
    isPlatformAdmin?: boolean;
    permissions?: Array<{ resource: string; action: string }>;
  }>('/users/me');
  if (profile.isPlatformAdmin === true) return true;
  return (
    profile.permissions?.some(
      (grant) =>
        (grant.resource === 'alerts' || grant.resource === '*')
        && (grant.action === 'write' || grant.action === '*')
    ) ?? false
  );
}
