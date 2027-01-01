import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { translateLegacyFilterKeys, type LegacyFilterKey, type LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { ListPageSize } from '@breeze/shared';
import { pageFromHash } from '@/lib/useHashParam';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import { decodeListFilter, encodeListFilter } from '../shared/list/listFilterCodec';
import { isTicketType } from './ticketType';

// 'review' is the inbound email review queue — a sibling surface, not a ticket
// query. It renders InboundReviewQueue instead of the queue, and is only
// present for admins (visibility gated by a 200 from the queue endpoint).
// 'archived' is the soft-deleted queue (GET /tickets?deleted=only) — a ticket
// query, but rendered as a restore-only list (no focus). tickets:manage-gated.
export type Tab = 'mine' | 'unassigned' | 'open' | 'breaching' | 'closed' | 'review' | 'archived';
export type LiveTab = Exclude<Tab, 'review' | 'archived'>;
/** The tabs of an open ticket, below 1024px. */
export type TicketTab = 'conversation' | 'details';
/** What a link can ask the ticket's page to start: the reply, or the question of Resolve. */
export type TicketLinkAction = 'reply' | 'resolve';
export type TicketSort = 'triage' | 'newest' | 'oldest' | 'updated' | 'due';

export const SORT_OPTIONS: Array<{ value: TicketSort; labelKey: string }> = [
  { value: 'triage', labelKey: 'triage' },
  { value: 'newest', labelKey: 'newest' },
  { value: 'oldest', labelKey: 'oldest' },
  { value: 'updated', labelKey: 'updated' },
  { value: 'due', labelKey: 'due' }
];

export const isTicketSort = (value: string): value is TicketSort =>
  SORT_OPTIONS.some((o) => o.value === value);

export const TABS: Array<{ id: LiveTab; labelKey: string }> = [
  { id: 'mine', labelKey: 'mine' },
  { id: 'unassigned', labelKey: 'unassigned' },
  { id: 'open', labelKey: 'open' },
  { id: 'breaching', labelKey: 'breaching' },
  { id: 'closed', labelKey: 'closed' }
];

export const isLiveTab = (value: unknown): value is LiveTab =>
  typeof value === 'string' && TABS.some((tab) => tab.id === value);

export function tabQuery(tab: LiveTab): string {
  switch (tab) {
    case 'mine': return 'statusGroup=open&assignee=me';
    case 'unassigned': return 'statusGroup=open&assignee=unassigned';
    case 'open': return 'statusGroup=open';
    // Server-defined: breached ∪ at-risk (pause-aware — paused clocks are frozen, so
    // paused tickets are intentionally excluded). Rows arrive pre-filtered.
    case 'breaching': return 'statusGroup=open&slaState=breaching';
    case 'closed': return 'statusGroup=closed&sort=newest';
  }
}

/** Whether a `queue=` value names a queue tab. */
const isTab = (value: string): value is Tab => isLiveTab(value) || value === 'review' || value === 'archived';

/** Conditions that are either set or not: the list can show only such tickets, not leave them out. */
export const FLAG_FIELDS = ['imported', 'wantsPerson', 'unreadReplies', 'waitingForTechnician'] as const;
export type FlagField = (typeof FLAG_FIELDS)[number];
export const flagCondition = (field: FlagField): FilterCondition => ({ field, operator: 'equals', value: true });

/** As many as the API lists at most; the last one is the usual size. */
export const QUEUE_PAGE_SIZES: readonly ListPageSize[] = [10, 25, 50, 100];
const USUAL_PAGE_SIZE: ListPageSize = 100;

// Hash layout (hash-based UI state per CLAUDE.md):
// `#<focus>&tab=details&site=<id>&queue=<tab>&sort=<sort>&filters=<group>&q=<search>&merged=1&page=<n>&size=<n>&do=reply&comment=<id>`.
// The bare segment is the focused ticket key (internal number or id): with it
// the page shows that ticket in focus, without it the triage board. Only a
// segment without `=` is one; a `key=value` nobody here knows is kept as it is.
// `tab=details` is the open ticket's Details tab, which exists below 1024px
// only: a wide screen shows both and leaves the key alone. Without it, and
// under a `comment=`, which is in the conversation, the conversation is shown.
// `queue=` is the queue tab: without it the page opens the tab it always did.
// `filters=` and `q=` are the shared filter bar's (`listFilterCodec.ts`). A
// value that cannot be read is kept too: it holds the list.
// `merged=1` is the "Show merged" list toggle (#8972): it adds rows, so it is
// no filter. `comment=` anchors one navigation to a message. `sort=` carries
// the queue sort; the default ('triage') is omitted, so plain `#T-2026-0001`
// hashes keep working.
// `page=` and `size=` are the list's; the first page and the usual size are not
// named. A page belongs to one view: any other tab, filter, search or sort
// starts at the first (`useTicketQueueHash`).
// `do=reply|resolve` starts that on the open ticket, once: the page takes it out
// of the address when it has read it. Row menus of other pages link with it.
// `site=` (#14528) lists only tickets on that site's devices. It is kept
// exactly as spelled, not shape-checked: a malformed key must reach the site
// resolver (`useSiteFromHash`) and show "not found", never fall back to the
// unfiltered queue. Absent = no site.

/** The filters links had a key of their own for: the sidebar's `#type=<type>` and bookmarks. */
const LEGACY_KEYS: LegacyFilterKeys = {
  type: ([value, ...more]) => (more.length === 0 && isTicketType(value) ? { field: 'type', operator: 'equals', value } : null),
  ...Object.fromEntries(
    FLAG_FIELDS.map((field): [string, LegacyFilterKey] => [
      field,
      (values) => (values.join() === '1' ? flagCondition(field) : values.join() === '0' ? undefined : null),
    ]),
  ),
};
const translate = (hash: string): string => translateLegacyFilterKeys(hash, { legacyKeys: LEGACY_KEYS });

// The whole queue hash as ONE piece of state (#8682 sweep). Focus, sort and
// filter must move together: with one `useHashState` per field, each field had
// its own hashchange listener, and an external change landed one field at a
// time while a state-to-hash writer could clobber the half-applied URL.
export type QueueHash = {
  selection: string | null;
  /** The open ticket's tab; absent for the conversation. */
  ticketTab?: 'details';
  /** The queue tab; absent when the hash names none. */
  queue?: Tab;
  sort: TicketSort;
  filter: FilterConditionGroup | null;
  /** The `filters` value when it cannot be read: never taken for "no filter". */
  unreadableFilter?: string;
  search: string;
  showMerged: boolean;
  page: number;
  pageSize: ListPageSize;
  /** What a link asks for on its ticket; gone once it was read. */
  action?: TicketLinkAction;
  comment: string | null;
  /** The site whose devices' tickets the queue lists; absent when the hash names none. */
  siteId?: string;
  /** `key=value` segments of nobody here, as they are spelled. */
  other?: readonly string[];
};
export const DEFAULT_QUEUE_HASH: QueueHash = {
  selection: null, sort: 'triage', filter: null, search: '', showMerged: false, page: 1, pageSize: USUAL_PAGE_SIZE, comment: null,
};

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Pure: takes the raw hash, with or without its leading `#`.
export function parseQueueHash(hash: string): QueueHash {
  const q: QueueHash = { ...DEFAULT_QUEUE_HASH };
  const other: string[] = [];
  for (const part of translate(hash).replace(/^#/, '').split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const value = part.slice(eq + 1);
    if (eq === -1) q.selection = part;
    else switch (part.slice(0, eq)) {
      case 'tab': q.ticketTab = value === 'details' ? value : undefined; break;
      case 'site': q.siteId = value; break;
      case 'queue': q.queue = isTab(value) ? value : undefined; break;
      case 'sort': if (isTicketSort(value)) q.sort = value; break;
      case 'filters': {
        const raw = decoded(value);
        q.filter = decodeListFilter(raw);
        q.unreadableFilter = raw !== '' && q.filter === null ? raw : undefined;
        break;
      }
      case 'q': q.search = decoded(value); break;
      case 'merged': q.showMerged = value === '1'; break;
      case 'page': q.page = pageFromHash(value); break;
      case 'size': q.pageSize = QUEUE_PAGE_SIZES.find((size) => String(size) === value) ?? USUAL_PAGE_SIZE; break;
      case 'do': if (value === 'reply' || value === 'resolve') q.action = value; break;
      case 'comment': q.comment = value || null; break;
      default: other.push(part);
    }
  }
  if (other.length > 0) q.other = other;
  if (q.comment) delete q.ticketTab;
  return q;
}

export function hashFor(q: Partial<QueueHash> & { selection: string | null }): string {
  const { selection, ticketTab, siteId, queue, sort, filter, unreadableFilter, search, showMerged, page, pageSize, action, comment, other = [] } = { ...DEFAULT_QUEUE_HASH, ...q };
  const parts: string[] = [];
  if (selection) parts.push(selection);
  if (selection && ticketTab) parts.push(`tab=${ticketTab}`);
  // Written even when empty: a key the URL carried is never dropped by a rewrite.
  if (siteId !== undefined) parts.push(`site=${siteId}`);
  if (queue) parts.push(`queue=${queue}`);
  if (sort !== 'triage') parts.push(`sort=${sort}`);
  const filters = encodeListFilter(filter) || unreadableFilter;
  if (filters) parts.push(`filters=${encodeURIComponent(filters)}`);
  if (search) parts.push(`q=${encodeURIComponent(search)}`);
  if (showMerged) parts.push('merged=1');
  if (page > 1) parts.push(`page=${page}`);
  if (pageSize !== USUAL_PAGE_SIZE) parts.push(`size=${pageSize}`);
  parts.push(...other);
  if (action) parts.push(`do=${action}`);
  if (comment) parts.push(`comment=${comment}`);
  return parts.length > 0 ? `#${parts.join('&')}` : '';
}

/** A link in its one form: with the filter keys of old links turned into `filters`, and with `queue` unless it names a tab. */
export function canonicalQueueHash(hash: string, queue?: Tab): string {
  const q = parseQueueHash(hash);
  if (queue && !q.queue) return hashFor({ ...q, queue });
  return translate(hash) === hash ? hash : hashFor(q);
}

/** Fields whose values belong to one organization. */
const ORG_FIELDS: readonly string[] = ['category', 'assignee', 'device'];

/**
 * What of the hash means the same in another organization (no leading `#`), or
 * null: the tab, the sort, the search, "Show merged", the page size and the conditions on
 * anything but a category, an assignee or a device. The page, the site, the open ticket and keys
 * nobody here knows stay behind. A filter that holds the list, because it
 * cannot be read or is no flat list of conditions, is kept as it is: it goes on
 * holding. One held only for one of those is let go with it.
 */
export function hashAcrossOrgSwitch(hash: string): string | null {
  const { queue, sort, filter, unreadableFilter, search, showMerged, pageSize } = parseQueueHash(hash);
  const kept = filter === null || isAnyOf(filter) || filter.conditions.some(isGroup)
    ? filter
    : { ...filter, conditions: filter.conditions.filter((c) => isGroup(c) || !ORG_FIELDS.includes(c.field)) };
  return hashFor({ selection: null, queue, sort, filter: kept?.conditions.length ? kept : null, unreadableFilter, search, showMerged, pageSize }).replace(/^#/, '') || null;
}

export const isUuid = (key: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);

// The queue tab a tech last worked in, per browser: /tickets/[id] opens in
// focus with that tab as its list context. A convenience, so storage failures
// (private mode, blocked site data) just fall back to "All open".
const QUEUE_TAB_KEY = 'breeze.tickets.queueTab';
export function readStoredQueueTab(): LiveTab | null {
  try {
    const value = window.localStorage.getItem(QUEUE_TAB_KEY);
    return isLiveTab(value) ? value : null;
  } catch {
    return null;
  }
}
export function storeQueueTab(tab: LiveTab): void {
  try {
    window.localStorage.setItem(QUEUE_TAB_KEY, tab);
  } catch {
    // Storage unavailable: the tab simply is not remembered.
  }
}
