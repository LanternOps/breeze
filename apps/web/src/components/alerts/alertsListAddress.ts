import { withoutAlertId } from './alertsHash';

/**
 * The alerts list as it was last shown in this tab, so that "Back to alerts" on
 * a record opens it with the filter the person came from. The organization is
 * kept with it: a filter on its devices says nothing in another one.
 */
const KEY = 'breeze.alerts.list';

export function rememberAlertsList(orgId: string | null, hash: string): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ orgId, hash: withoutAlertId(hash) }));
  } catch {
    // Without storage the way back is the plain list.
  }
}

/** The address of that list; the plain list when none was shown for this organization. */
export function alertsListAddress(orgId: string | null): string {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(KEY) ?? 'null') as { orgId?: unknown; hash?: unknown } | null;
    if (stored && stored.orgId === orgId && typeof stored.hash === 'string' && stored.hash.startsWith('#')) return `/alerts${stored.hash}`;
  } catch {
    // Unreadable: the plain list.
  }
  return '/alerts';
}
