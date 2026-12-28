import { useRef } from 'react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { loadErrorFromThrown, readBody, useRead } from '../shared/states';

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
  /** What was read stays when another approver appears: only that one is asked for. `null`: refused, gone or nameless. */
  const known = useRef(new Map<string, string | null>());
  const read = useRead(asked, async (key, signal) => {
    await Promise.all(key.split(',').filter((id) => !known.current.has(id)).map(async (id) => {
      try {
        const user = await readBody<{ name?: string | null; email?: string | null } | null>(
          await fetchWithAuth(`/users/${encodeURIComponent(id)}`, { signal }),
        );
        known.current.set(id, user?.name?.trim() || user?.email?.trim() || null);
      } catch (err) {
        if (signal.aborted) return;
        const kind = loadErrorFromThrown(err)?.kind;
        if (kind === 'forbidden' || kind === 'notFound') known.current.set(id, null);
        else console.warn('[useApproverNames] an approver could not be named:', err);
      }
    }));
    return true;
  });
  const pending = asked !== null && read.data === null;
  return (userId) => {
    if (userId === ownId) return { self: true };
    return { self: false, name: known.current.get(userId) ?? (pending && !known.current.has(userId) ? undefined : null) };
  };
}
