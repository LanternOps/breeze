import { writeHashKeys } from './hashParams';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from './orgSwitch';

// The palette shows a few rows of each kind. What ends a kind of which there is more.

/** The lists that can be opened with a search in their address. */
const LISTS: Record<string, { path: string; hash?: string }> = {
  devices: { path: '/devices' },
  organizations: { path: '/organizations' },
  sites: { path: '/sites' },
  scripts: { path: '/scripts' },
  alerts: { path: '/alerts' },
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
  return list && `${list.path}#${writeHashKeys(list.hash ?? '', { q: [text] }, []).replace(/^#/, '')}`;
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
