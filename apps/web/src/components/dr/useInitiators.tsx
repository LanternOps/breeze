import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { UserLink } from '../remote/UserLink';
import { readBody, useRead } from '../shared/states/useRead';

type Person = { name?: string | null; email?: string | null } | null;

/**
 * Names who started a run. An execution holds only the id; the name is read
 * from the user, where the viewer may read one.
 */
export function useInitiators(userIds: Array<string | null>): (userId: string | null) => ReactNode {
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  const ownId = useAuthStore((state) => state.user?.id);
  const mayRead = can('users', 'read');
  const others = [...new Set(userIds)].filter((id): id is string => !!id && id !== ownId).sort();
  const people = useRead(mayRead && others.length > 0 ? others.join(',') : null, async (key, signal) => {
    const found = await Promise.allSettled(key.split(',').map(async (id) => {
      const person = await readBody<Person>(await fetchWithAuth(`/users/${encodeURIComponent(id)}`, { signal }));
      return [id, person?.name?.trim() || person?.email?.trim() || ''] as const;
    }));
    return new Map(found.flatMap((result) => (result.status === 'fulfilled' && result.value[1] ? [result.value] : [])));
  });

  return (userId) => {
    if (!userId) return t('dRDashboard.initiatedBySystem');
    if (userId === ownId) return t('dRDashboard.initiatedByYou');
    if (!mayRead) return t('dRDashboard.initiatedByHidden');
    const name = people.data?.get(userId);
    if (name) return <UserLink id={userId} name={name} />;
    return people.loading ? '…' : t('dRDashboard.initiatedByUnknown');
  };
}
