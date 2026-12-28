import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { readBody, useRead } from '../shared/states';

/** `self` for the viewer; `undefined` while a name loads; `null` when there is none to be had. */
export type ApproverName = { self: true } | { self: false; name: string | null | undefined };

/**
 * Names the users who approved the steps of a run, which holds only their ids. The viewer's
 * own id needs no read; any other goes through `/users/:id`, which asks for `users:read`.
 */
export function useApproverNames(userIds: ReadonlyArray<string | null>): (userId: string) => ApproverName {
  const { can } = usePermissions();
  const ownId = useAuthStore((state) => state.user?.id);
  const others = [...new Set(userIds)].filter((id): id is string => !!id && id !== ownId).sort();
  const asked = can('users', 'read') && others.length > 0 ? others.join(',') : null;
  const read = useRead(asked, async (key, signal) => {
    const found = await Promise.allSettled(key.split(',').map(async (id) => {
      const user = await readBody<{ name?: string | null; email?: string | null } | null>(
        await fetchWithAuth(`/users/${encodeURIComponent(id)}`, { signal }),
      );
      return [id, user?.name?.trim() || user?.email?.trim() || null] as const;
    }));
    return new Map(found.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])));
  });
  const pending = asked !== null && read.data === null && read.error === null;
  return (userId) => (userId === ownId ? { self: true } : { self: false, name: pending ? undefined : read.data?.get(userId) ?? null });
}
