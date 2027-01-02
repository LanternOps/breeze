import { registerLogoutHook } from '../../stores/logoutHooks';

/**
 * The monitors list as it was last shown in this tab, so that the way back from
 * a monitor opens it with the view, filter and page the person came from. It
 * belongs to one user and one organization: a filter on what one of them owns
 * says nothing in another one. Sign-out does not unload the tab, so it is
 * forgotten there. The same as `lib/alertsListAddress.ts` for the alerts.
 */
const KEY = 'breeze.monitors.list';
export const MONITORS_LIST = '/alerts/monitors';

/** `hash` is the address of the list alone. Without a user nothing is kept. */
export function rememberMonitorsList(userId: string | null | undefined, orgId: string | null, hash: string): void {
  if (!userId) return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ userId, orgId, hash }));
  } catch {
    // Without storage the way back is the plain list.
  }
}

/** The address of that list; the plain list when this user was shown none for this organization. Not while rendering: it reads storage. */
export function monitorsListAddress(userId: string | null | undefined, orgId: string | null): string {
  if (!userId) return MONITORS_LIST;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null') as { userId?: unknown; orgId?: unknown; hash?: unknown } | null;
    if (stored?.userId === userId && stored.orgId === orgId && typeof stored.hash === 'string' && stored.hash.startsWith('#')) return `${MONITORS_LIST}${stored.hash}`;
  } catch {
    // Unreadable: the plain list.
  }
  return MONITORS_LIST;
}

registerLogoutHook(() => {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Storage disabled: nothing was kept.
  }
});
