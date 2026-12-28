import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { usePermissions } from '../../lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { readBody, useRead } from '../shared/states';

export interface DeviceNames {
  byId: ReadonlyMap<string, string>;
  loading: boolean;
}

/** The names of the devices of apply requests, which hold only their ids. */
export function useRequestDeviceNames(deviceIds: string[], orgId: string | undefined): DeviceNames {
  const devices = useDeviceOptions({ orgId, includeIds: deviceIds, limit: 1, enabled: deviceIds.length > 0 });
  return {
    byId: new Map(devices.options.map((device) => [device.id, deviceDisplayLabel(device.displayName, device.hostname, device.id)])),
    loading: deviceIds.length > 0 && (devices.state === 'loading' || devices.state === 'stale'),
  };
}

/** Every device of a request by name, and how many have none that this user can see. */
export function RequestDevices({ deviceIds, names, testId }: { deviceIds: string[]; names: DeviceNames; testId: string }): JSX.Element {
  const { t } = useTranslation('security');
  const known = deviceIds.flatMap((id) => {
    const name = names.byId.get(id);
    return name ? [{ id, name }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
  const unnamed = deviceIds.length - known.length;
  return (
    <ul data-testid={testId} tabIndex={0} aria-label={t('auditBaselinesBaselineApplyTab.approvalsTable.devices')} className="max-h-40 space-y-0.5 overflow-y-auto text-xs">
      {known.map(({ id, name }) => <li key={id} className="wrap-break-word">{name}</li>)}
      {unnamed > 0 && (
        <li className="text-muted-foreground">
          {names.loading
            ? t('auditBaselinesBaselineApplyTab.parties.namesLoading')
            : t('auditBaselinesBaselineApplyTab.parties.unnamedDevices', { count: unnamed })}
        </li>
      )}
    </ul>
  );
}

/**
 * Names the users who made the requests. The user's own id needs no read; any
 * other goes through the scoped `/users/:id`, which not every approver may read.
 */
export function useRequesterName(userIds: string[]): (userId: string) => string {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const ownId = useAuthStore((state) => state.user?.id);
  const mayRead = can('users', 'read');
  const others = [...new Set(userIds)].filter((id) => id && id !== ownId).sort();
  const read = useRead(mayRead && others.length > 0 ? others.join(',') : null, async (key, signal) => {
    const found = await Promise.allSettled(key.split(',').map(async (id) => {
      const user = await readBody<{ name?: string | null; email?: string | null } | null>(
        await fetchWithAuth(`/users/${encodeURIComponent(id)}`, { signal }),
      );
      return [id, user?.name?.trim() || user?.email?.trim() || ''] as const;
    }));
    return new Map(found.flatMap((result) => (result.status === 'fulfilled' && result.value[1] ? [result.value] : [])));
  });
  return (userId) => {
    if (userId === ownId) return t('auditBaselinesBaselineApplyTab.parties.you');
    return read.data?.get(userId)
      ?? (read.loading
        ? t('auditBaselinesBaselineApplyTab.parties.requesterLoading')
        : t('auditBaselinesBaselineApplyTab.parties.requesterUnnamed'));
  };
}
