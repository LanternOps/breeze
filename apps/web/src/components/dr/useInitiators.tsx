import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { UserLink } from '../remote/UserLink';
import { loadErrorFromThrown, type LoadFailureKind } from '../shared/states/loadError';
import { readBody, useRead } from '../shared/states/useRead';

type Found = { name: string; failure?: LoadFailureKind };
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
    const found = await Promise.all(key.split(',').map(async (id) => {
      try {
        const person = await readBody<Person>(await fetchWithAuth(`/users/${encodeURIComponent(id)}`, { signal }));
        return [id, { name: person?.name?.trim() || person?.email?.trim() || '' }] as const;
      } catch (err) {
        if (signal.aborted) throw err;
        return [id, { name: '', failure: loadErrorFromThrown(err)?.kind ?? 'error' }] as const;
      }
    }));
    return new Map<string, Found>(found);
  });

  return (userId) => {
    if (!userId) return t('dRDashboard.initiatedBySystem');
    if (userId === ownId) return t('dRDashboard.initiatedByYou');
    if (!mayRead) return t('dRDashboard.initiatedByHidden');
    const person = people.data?.get(userId);
    if (person?.name) return <UserLink id={userId} name={person.name} />;
    if (!person) return people.loading ? '…' : t('dRDashboard.initiatedByUnread');
    if (person.failure === 'forbidden') return t('dRDashboard.initiatedByHidden');
    // Only a user who is not there is unknown; one who could not be read is not.
    return person.failure && person.failure !== 'notFound' ? t('dRDashboard.initiatedByUnread') : t('dRDashboard.initiatedByUnknown');
  };
}
