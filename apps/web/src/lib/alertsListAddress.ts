/**
 * The alerts list as it was last shown in this tab, so that "Back to alerts" on
 * a record opens it with the filter the person came from. The organization is
 * kept with it: a filter on its devices says nothing in another one.
 *
 * It belongs to one signed-in user. Sign-out does not unload the tab, so
 * stores/auth.ts clears it there, and names the user through
 * `setAlertsListOwner`. Without a user nothing is kept or used. This module
 * imports nothing from stores/auth.ts.
 */
const KEY = 'breeze.alerts.list';

let owner: string | null = null;

export function setAlertsListOwner(userId: string | null): void {
  owner = userId;
}

/** `hash` is the address of the list alone, without an opened alert. */
export function rememberAlertsList(orgId: string | null, hash: string): void {
  if (!owner) return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ userId: owner, orgId, hash }));
  } catch {
    // Without storage the way back is the plain list.
  }
}

export function clearAlertsList(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Storage disabled: nothing was kept.
  }
}

/** The address of that list; the plain list when this user was shown none for this organization. */
export function alertsListAddress(orgId: string | null): string {
  if (!owner) return '/alerts';
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null') as { userId?: unknown; orgId?: unknown; hash?: unknown } | null;
    if (stored?.userId === owner && stored.orgId === orgId && typeof stored.hash === 'string' && stored.hash.startsWith('#')) return `/alerts${stored.hash}`;
  } catch {
    // Unreadable: the plain list.
  }
  return '/alerts';
}
