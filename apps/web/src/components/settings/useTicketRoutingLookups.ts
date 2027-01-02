import { useEffect, useMemo, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { ROUTING_SETTABLE_CORE_STATUSES } from './ticketRoutingModel';

export interface LookupUser {
  id: string;
  name: string | null;
  email: string;
}
export interface LookupCategory {
  id: string;
  name: string;
  isActive?: boolean;
}
export interface LookupStatus {
  id: string;
  name: string;
  coreStatus: string;
}

export interface RoutingLookups {
  users: LookupUser[];
  /** `denied`: this person may not read the list of users, so `users` is empty. */
  usersState: 'loading' | 'read' | 'denied' | 'notRead';
  /** The active categories: what a new choice can be. */
  categories: LookupCategory[];
  /** What is known about a category that a rule holds, which may be switched off or gone. */
  categoryState: (id: string) => CategoryState;
  /** Active statuses a rule may set (core new / open / pending / on_hold). */
  statuses: LookupStatus[];
  /** True when a read failed: the pickers are then incomplete, not empty by design. `denied` is no failed read. */
  loadFailed: boolean;
}

export type CategoryState =
  | { kind: 'active' | 'off'; name: string }
  /** The read worked and does not hold it. */
  | { kind: 'unavailable' }
  | { kind: 'loading' | 'notRead' };

const FAILED = Symbol('lookup-failed');

async function readJson(url: string): Promise<unknown> {
  try {
    const res = await fetchWithAuth(url);
    if (!res.ok) {
      console.warn(`[ticket-routing] lookup ${url} failed: HTTP ${res.status}`);
      return FAILED;
    }
    return await res.json();
  } catch (err) {
    console.warn(`[ticket-routing] lookup ${url} failed`, err);
    return FAILED;
  }
}

function rowsOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (body === FAILED) return [];
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data : [];
}

/**
 * Select options for the rule drawer and the test panel, from the endpoints the
 * other ticket settings use: GET /users, GET /ticket-categories and the
 * `statuses` list of GET /ticket-config. Each degrades independently to an empty
 * list, and `loadFailed` tells the tab to say so (a failed read must not look
 * like "no users" or make an existing reference look unavailable). The list of
 * users is read only by a person who has the permission for it.
 */
export function useTicketRoutingLookups(): RoutingLookups {
  const { permissions, can } = usePermissions();
  const known = permissions !== undefined;
  const mayReadUsers = can('users', 'read');
  const [userList, setUserList] = useState<Pick<RoutingLookups, 'users' | 'usersState'>>({ users: [], usersState: 'loading' });
  const [lookups, setLookups] = useState<Omit<RoutingLookups, 'users' | 'usersState'>>({
    categories: [], categoryState: () => ({ kind: 'loading' }), statuses: [], loadFailed: false,
  });

  useEffect(() => {
    if (!known) return;
    if (!mayReadUsers) {
      setUserList({ users: [], usersState: 'denied' });
      return;
    }
    let cancelled = false;
    setUserList({ users: [], usersState: 'loading' });
    void readJson('/users').then((body) => {
      if (cancelled) return;
      setUserList({
        users: (rowsOf(body) as LookupUser[]).filter((u) => u?.id),
        usersState: body === FAILED ? 'notRead' : 'read',
      });
    });
    return () => {
      cancelled = true;
    };
  }, [known, mayReadUsers]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [catBody, cfgBody] = await Promise.all([readJson('/ticket-categories'), readJson('/ticket-config')]);
      if (cancelled) return;
      const loadFailed = catBody === FAILED || cfgBody === FAILED;
      const allCategories = (rowsOf(catBody) as LookupCategory[]).filter((c) => c?.id);
      const categories = allCategories.filter((c) => c.isActive !== false);
      const categoryState = (id: string): CategoryState => {
        if (catBody === FAILED) return { kind: 'notRead' };
        const category = allCategories.find((c) => c.id === id);
        if (!category) return { kind: 'unavailable' };
        return { kind: category.isActive === false ? 'off' : 'active', name: category.name };
      };
      const rawStatuses = cfgBody === FAILED ? undefined : (cfgBody as { data?: { statuses?: Array<LookupStatus & { isActive?: boolean }> } } | null)
        ?.data?.statuses;
      const statuses = (rawStatuses ?? []).filter(
        (s) => s?.id && s.isActive !== false && ROUTING_SETTABLE_CORE_STATUSES.includes(s.coreStatus),
      );
      setLookups({ categories, categoryState, statuses, loadFailed });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return useMemo(
    () => ({ ...lookups, ...userList, loadFailed: lookups.loadFailed || userList.usersState === 'notRead' }),
    [lookups, userList],
  );
}
