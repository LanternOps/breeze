import { statusOrder } from '../components/alerts/alertConfig';
import { encodeAlertsHash } from '../components/alerts/alertsLink';
import { writeHashKeys } from './hashParams';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from './orgSwitch';

// The palette shows a few rows of each kind. What ends a kind of which there is more.

/** A list that can be opened with a search in its address, and what else makes it look at all that the search did. */
type List = { path: string; hash?: string; min?: number };
// Removed devices too. The list drops a search of one character (`MIN_SEARCH` in `deviceListClient.ts`).
const DEVICES: List = { path: '/devices', hash: 'removed=1', min: 2 };
const LISTS: Record<string, List> = {
  devices: DEVICES,
  // Serial numbers and IP addresses; the list does not search MAC addresses.
  identifiers: DEVICES,
  organizations: { path: '/organizations' },
  sites: { path: '/sites' },
  scripts: { path: '/scripts' },
  // Dismissed alerts too, which the list shows only when they are named.
  alerts: { path: '/alerts', hash: encodeAlertsHash({ status: statusOrder }) },
  // This list has no tab for all tickets. Without a tab in the address it takes the one used last.
  tickets: { path: '/tickets', hash: 'queue=open' },
};

/** The kinds of which the API has more than it answered; an older one does not say. */
export function pickMore(payload: unknown): string[] {
  const more = (payload as { more?: unknown } | null | undefined)?.more;
  return Array.isArray(more) ? more.filter((kind): kind is string => typeof kind === 'string') : [];
}

/** The address of the kind's list with this search, or null where the list takes none. */
export function listWithSearch(kind: string, text: string): string | null {
  const list = Object.hasOwn(LISTS, kind) ? LISTS[kind]! : null;
  if (!list || text.length < (list.min ?? 1)) return null;
  return `${list.path}#${writeHashKeys(list.hash ?? '', { q: [text] }, []).replace(/^#/, '')}`;
}

/**
 * Opens a list for all organizations: the palette searched them all, while a list
 * shows the one of the header. On the list's own page the switch must be one in
 * place: only that draws the page again, and it takes the new search along.
 */
export async function openInAllOrganizations(href: string, message: string): Promise<void> {
  const [path, hash = ''] = href.split('#');
  if (window.location.pathname.replace(/(.)\/$/, '$1') !== path) return applyOrgSwitch(null, message, href);
  const release = keepHashAcrossOrgSwitch(() => hash);
  try {
    await applyOrgSwitch(null, message);
  } finally {
    release();
  }
}
