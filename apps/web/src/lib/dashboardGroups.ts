import { useCallback, useEffect, useState } from 'react';
import { ERROR_CODES, MAX_DASHBOARD_GROUPS, type DashboardGroup } from '@breeze/shared';
import { showToast } from '../components/shared/Toast';
import { withRequestLimit } from '../hooks/requestLimit';
import { fetchWithAuth } from '../stores/auth';
import { HttpError, throwIfNotOk } from './httpError';
import { i18n } from './i18n';
import { ActionError, runAction } from './runAction';

export const DASHBOARD_GROUPS_PATH = '/users/me/preferences/dashboard-groups';

/** Resolves the groups shown on the dashboard; throws an HttpError on a non-OK answer. */
export async function loadDashboardGroups(signal?: AbortSignal): Promise<DashboardGroup[]> {
  const ask = (own?: AbortSignal) => fetchWithAuth(DASHBOARD_GROUPS_PATH, { signal: own });
  const res = throwIfNotOk(await (signal ? withRequestLimit(signal, ask) : ask()));
  const body = (await res.json()) as { data?: DashboardGroup[] };
  return Array.isArray(body.data) ? body.data : [];
}

function parseGroupIds(body: unknown): string[] {
  const ids = (body as { data?: { groupIds?: unknown } } | null)?.data?.groupIds;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
    throw new Error('Unexpected dashboard groups answer');
  }
  return ids as string[];
}

function writeGroup(method: 'PUT' | 'DELETE', groupId: string): Promise<string[]> {
  return runAction<string[]>({
    request: () =>
      fetchWithAuth(`${DASHBOARD_GROUPS_PATH}/${encodeURIComponent(groupId)}`, { method }),
    errorFallback: i18n.t('common:dashboard.groups.saveFailed'),
    parseSuccess: parseGroupIds,
  });
}

/** PUT through runAction; resolves the stored ids from the answer. */
export const showOnDashboard = (groupId: string) => writeGroup('PUT', groupId);

/** DELETE through runAction; resolves the stored ids from the answer. */
export const removeFromDashboard = (groupId: string) => writeGroup('DELETE', groupId);

export interface DashboardGroupsState {
  /** Ids shown on the dashboard, in stored order; null until a read lands, or after a refused read. */
  groupIds: string[] | null;
  loading: boolean;
  /** The read was refused (403/404): callers hide their controls. */
  unavailable: boolean;
  /** At MAX_DASHBOARD_GROUPS: an add would be refused by the server. */
  atLimit: boolean;
  /** The id whose write is in flight, or null. */
  pendingId: string | null;
  isShown: (groupId: string) => boolean;
  /** Adds (when not shown) or removes (when shown). Never throws. */
  toggle: (groupId: string) => Promise<void>;
}

export function useDashboardGroups(): DashboardGroupsState {
  const [groupIds, setGroupIds] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const read = useCallback(async (signal?: AbortSignal) => {
    try {
      const groups = await loadDashboardGroups(signal);
      if (signal?.aborted) return;
      setGroupIds(groups.map((g) => g.id));
      setUnavailable(false);
    } catch (err) {
      if (signal?.aborted) return;
      const refused = err instanceof HttpError && (err.status === 403 || err.status === 404);
      setUnavailable(refused);
      // A refusal drops the ids; any other failure keeps those already read,
      // so a failed re-read after a write does not take the toggles away.
      if (refused) setGroupIds(null);
      else console.error('[dashboardGroups] read failed', err);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal);
    return () => controller.abort();
  }, [read]);

  const isShown = useCallback((id: string) => groupIds?.includes(id) ?? false, [groupIds]);

  const toggle = useCallback(
    async (groupId: string) => {
      const adding = !isShown(groupId);
      setPendingId(groupId);
      try {
        setGroupIds(await (adding ? showOnDashboard(groupId) : removeFromDashboard(groupId)));
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
        if (!(err instanceof ActionError)) {
          showToast({ type: 'error', message: i18n.t('common:dashboard.groups.saveFailed') });
        } else if (adding && (err.status === 409 || err.code === ERROR_CODES.DEVICE_GROUP_NOT_FOUND)) {
          await read(); // the stored set may have changed in another tab
        }
      } finally {
        setPendingId(null);
      }
    },
    [isShown, read],
  );

  const atLimit = groupIds !== null && groupIds.length >= MAX_DASHBOARD_GROUPS;
  return { groupIds, loading, unavailable, atLimit, pendingId, isShown, toggle };
}
