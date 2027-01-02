import { create } from 'zustand';
import { isDeviceRecordPath } from '../lib/deviceStaticPages';
import { isItemPagePath } from '../lib/itemPages';
import { currentSiteAddress } from '../lib/siteAddress';

/**
 * Recently opened devices and recently visited pages, per signed-in user.
 *
 * Client-only. Persisted to localStorage under a key that includes the user id
 * so a shared browser never shows one account's device names to another. The
 * in-memory lists are emptied on logout (`hydrate(null)`); the on-disk copy for
 * that user stays so their next sign-in on the same browser restores it.
 *
 * Writers no-op until `hydrate(userId)` has run — the `GlobalShortcuts` island
 * mounted by DashboardLayout does that from the auth store. Readers (sidebar
 * Recent group, dashboard card, command palette) call `useRecentsStore` like any other store.
 */

export const MAX_RECENT_DEVICES = 10;
export const MAX_RECENT_PAGES = 10;

export interface RecentDevice {
  id: string;
  /** displayName || hostname at the time it was opened. */
  name: string;
  orgId?: string;
  openedAt: number;
}

export interface RecentPage {
  /** pathname + search, no hash. */
  path: string;
  /** The page's own title ("Quote", "Organization"). */
  title: string;
  /** The item a detail page shows ("Q-0042 Acme firewall"), once it has loaded. */
  name?: string;
  /** Whose that item is, where its page says so (see `usePageItem`). */
  orgId?: string;
  visitedAt: number;
}

/** What a detail page says of the item it shows. */
type PageItem = Pick<RecentPage, 'name' | 'orgId'>;

export interface RecentsState {
  userId: string | null;
  devices: RecentDevice[];
  pages: RecentPage[];
  hydrate: (userId: string | null) => void;
  recordDevice: (device: { id: string; name: string; orgId?: string }) => void;
  forgetDevice: (id: string) => void;
  /**
   * A visit, with what is known of the item already. `insteadOf`: another address
   * of the same item, which is not remembered beside this one. The page of one item
   * waits for its name: left before that, it is not remembered.
   */
  recordPage: (page: { path: string; title: string; insteadOf?: string } & PageItem) => void;
  /** Attach the displayed item's name, and its organization where the page knows it, to a detail page (see `usePageItem`). */
  namePage: (path: string, name: string, orgId?: string | null) => void;
  /** What was reported before its page visit was recorded; applied by `recordPage`. Not persisted. */
  pendingPage: { path: string } & PageItem | null;
  /** The page of one item that is open, while its name is not known. Not persisted. */
  unnamedVisit: RecentPage | null;
}

const STORAGE_PREFIX = 'breeze.recents.';

export function recentsStorageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

// Paths whose visit is not worth remembering: auth surfaces, and device detail
// pages (those are tracked as recent DEVICES, with the device's own name).
const EXCLUDED_PREFIXES = ['/login', '/logout', '/auth/', '/register', '/reset-password', '/verify'];

export function isRecordablePagePath(path: string): boolean {
  if (EXCLUDED_PREFIXES.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p))) return false;
  return !isDeviceRecordPath(path);
}

type Persisted = { devices: RecentDevice[]; pages: RecentPage[] };

/** The board of tickets shows many of them: each is remembered under its own address, and nothing of it here. */
function isTicketBoard(path: string): boolean {
  return path.split('?')[0] === '/tickets';
}

/** Former addresses become today's; a page saved under both stands once, at its last visit, with its name. */
function atCurrentAddresses(pages: RecentPage[]): RecentPage[] {
  const byPath = new Map<string, RecentPage>();
  for (const page of pages) {
    const path = currentSiteAddress(page.path);
    const newer = byPath.get(path);
    if (!newer) byPath.set(path, { ...page, path });
    else {
      byPath.set(path, {
        ...newer,
        ...(!newer.name && page.name ? { name: page.name } : {}),
        ...(!newer.orgId && page.orgId ? { orgId: page.orgId } : {}),
      });
    }
  }
  return [...byPath.values()];
}

/** The page of one item without its name says only of what kind it is, and so do all the others of that kind. */
function lacksItsName({ path, name }: Pick<RecentPage, 'path' | 'name'>): boolean {
  return !name?.trim() && isItemPagePath(path);
}

function readPersisted(userId: string): Persisted {
  const empty: Persisted = { devices: [], pages: [] };
  try {
    const raw = localStorage.getItem(recentsStorageKey(userId));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<Persisted> | null;
    if (!parsed || typeof parsed !== 'object') return empty;
    const devices = (Array.isArray(parsed.devices) ? parsed.devices : [])
      .filter(
        (d): d is RecentDevice =>
          !!d && typeof d === 'object' && typeof d.id === 'string' && typeof d.name === 'string',
      )
      .slice(0, MAX_RECENT_DEVICES);
    const pages = atCurrentAddresses(
      (Array.isArray(parsed.pages) ? parsed.pages : [])
        .filter(
          (p): p is RecentPage =>
            !!p && typeof p === 'object' && typeof p.path === 'string' && typeof p.title === 'string',
        )
        .map((p) => (p.name === undefined || typeof p.name === 'string' ? p : { ...p, name: undefined }))
        .map((p) => (p.orgId === undefined || typeof p.orgId === 'string' ? p : { ...p, orgId: undefined }))
        .map((p) => (isTicketBoard(p.path) ? { path: p.path, title: p.title, visitedAt: p.visitedAt } : p)),
    ).filter((p) => !lacksItsName(p)).slice(0, MAX_RECENT_PAGES);
    return { devices, pages };
  } catch {
    return empty;
  }
}

function writePersisted(userId: string, data: Persisted): void {
  try {
    localStorage.setItem(recentsStorageKey(userId), JSON.stringify(data));
  } catch {
    /* Storage unavailable (private mode, quota) — recents are a convenience. */
  }
}

export const useRecentsStore = create<RecentsState>()((set, get) => ({
  userId: null,
  devices: [],
  pages: [],
  pendingPage: null,
  unnamedVisit: null,

  hydrate: (userId) => {
    if (userId === get().userId && userId !== null) return;
    if (userId === null) {
      set({ userId: null, devices: [], pages: [], pendingPage: null, unnamedVisit: null });
      return;
    }
    const { devices, pages } = readPersisted(userId);
    set({ userId, devices, pages, unnamedVisit: null });
  },

  recordDevice: ({ id, name, orgId }) => {
    const { userId, devices, pages } = get();
    if (!userId || !id) return;
    const entry: RecentDevice = { id, name: name || id, orgId, openedAt: Date.now() };
    const next = [entry, ...devices.filter((d) => d.id !== id)].slice(0, MAX_RECENT_DEVICES);
    set({ devices: next });
    writePersisted(userId, { devices: next, pages });
  },

  forgetDevice: (id) => {
    const { userId, devices, pages } = get();
    if (!userId) return;
    const next = devices.filter((d) => d.id !== id);
    if (next.length === devices.length) return;
    set({ devices: next });
    writePersisted(userId, { devices: next, pages });
  },

  recordPage: ({ path, title, insteadOf, ...item }) => {
    const { userId, devices, pages, pendingPage } = get();
    if (!userId || !path || !isRecordablePagePath(path.split('?')[0])) return;
    // The path carries the item id, so a revisit shows the same item: keep what is known of it.
    const before = pages.find((p) => p.path === path);
    const reported = pendingPage?.path === path ? pendingPage : undefined;
    const name = item.name ?? reported?.name ?? before?.name;
    const orgId = item.orgId ?? reported?.orgId ?? before?.orgId;
    const entry: RecentPage = {
      path, title: title || path, visitedAt: Date.now(), ...(name ? { name } : {}), ...(orgId ? { orgId } : {}),
    };
    if (lacksItsName(entry)) {
      set({ pendingPage: null, unnamedVisit: entry });
      return;
    }
    const next = [entry, ...pages.filter((p) => p.path !== path && p.path !== insteadOf)].slice(0, MAX_RECENT_PAGES);
    set({ pages: next, pendingPage: null, unnamedVisit: null });
    writePersisted(userId, { devices, pages: next });
  },

  namePage: (path, name, orgId) => {
    const trimmed = name.trim();
    if (trimmed) describePage(path, { name: trimmed, ...(orgId ? { orgId } : {}) });
  },
}));

/** Adds to a remembered page, or keeps it for the visit that is about to be recorded. */
function describePage(path: string, item: PageItem): void {
  const { userId, devices, pages, pendingPage, unnamedVisit } = useRecentsStore.getState();
  if (!userId || !path) return;
  if (unnamedVisit?.path === path) {
    const next = [{ ...unnamedVisit, ...item }, ...pages.filter((p) => p.path !== path)].slice(0, MAX_RECENT_PAGES);
    useRecentsStore.setState({ pages: next, unnamedVisit: null });
    writePersisted(userId, { devices, pages: next });
    return;
  }
  if (!pages.some((p) => p.path === path)) {
    useRecentsStore.setState({ pendingPage: { ...(pendingPage?.path === path ? pendingPage : {}), path, ...item } });
    return;
  }
  const next = pages.map((p) => (p.path === path ? { ...p, ...item } : p));
  useRecentsStore.setState({ pages: next });
  writePersisted(userId, { devices, pages: next });
}

export type RecentEntryKind = 'device' | 'org' | 'ticket' | 'alert' | 'site' | 'page';

export interface RecentEntry {
  kind: RecentEntryKind;
  href: string;
  label: string;
  at: number;
  /** Known for a device, a ticket, an alert and a site; absent from one remembered before it was kept. */
  orgId?: string;
}

export const DEFAULT_RECENT_ENTRY_LIMIT = 10;

const RECORD_KIND_PATTERNS: Array<[RegExp, RecentEntryKind]> = [
  [/^\/organizations\/[^/]+$/, 'org'],
  [/^\/tickets\/[^/]+$/, 'ticket'],
  [/^\/alerts\/[^/]+$/, 'alert'],
  [/^\/sites\/[^/]+$/, 'site'],
];

function kindFromPath(path: string): RecentEntryKind {
  const pathname = path.split('?')[0];
  return RECORD_KIND_PATTERNS.find(([re]) => re.test(pathname))?.[1] ?? 'page';
}

/**
 * One recency-ordered list of recently opened things: devices plus pages that
 * carry an item name (hub/list pages have none and are never listed). The page
 * currently open (matched by pathname) is excluded.
 */
export function selectRecentEntries(
  state: Pick<RecentsState, 'devices' | 'pages'>,
  currentPath: string,
  limit: number = DEFAULT_RECENT_ENTRY_LIMIT,
): RecentEntry[] {
  const current = currentPath.split('?')[0];
  const entries: RecentEntry[] = [];
  for (const d of state.devices) {
    entries.push({ kind: 'device', href: `/devices/${d.id}`, label: d.name, at: d.openedAt, ...(d.orgId ? { orgId: d.orgId } : {}) });
  }
  for (const p of state.pages) {
    const label = p.name?.trim();
    if (!label) continue;
    entries.push({ kind: kindFromPath(p.path), href: p.path, label, at: p.visitedAt, ...(p.orgId ? { orgId: p.orgId } : {}) });
  }
  const seen = new Set<string>();
  return entries
    .filter((e) => e.href.split('?')[0] !== current)
    .sort((a, b) => b.at - a.at)
    .filter((e) => (seen.has(e.href) ? false : (seen.add(e.href), true)))
    .slice(0, limit);
}
