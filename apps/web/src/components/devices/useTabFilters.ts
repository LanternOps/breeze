import { useCallback, useRef } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { pageFromHash } from '@/lib/useHashParam';
import { useHashState } from '@/lib/useHashState';

/** The keys each tab keeps its filters under (`RecordTab.hashKeys`): they leave the address with the tab. */
export const TAB_FILTER_KEYS = {
  // Beside these the tab's address holds `chat`, the open transcript (`EarlierChats`).
  tickets: ['ticketStatus', 'ticketSearch', 'ticketRows'],
  alerts: ['alertStatus', 'alertFrom', 'alertTo', 'alertSeverity', 'alertRows'],
  performance: ['perfRange', 'storageRange'],
  software: ['swSearch', 'swPublisher', 'swType', 'swPage'],
  vulnerabilities: ['vulnStatus', 'vulnShow'],
  activities: ['actSearch', 'actCategory', 'actSource', 'actResult', 'actPage'],
  'change-history': ['changeType', 'changeAction'],
  // A link from another page names its source and window by `source`, `from` and `to` (`deviceEventLogLink`).
  eventlog: ['logLevel', 'logCategory', 'logSource', 'logFrom', 'logTo', 'logPage'],
} as const;

/** The rows a tab shows at first, and how many "Show more" adds. */
export const TAB_ROWS_STEP = 50;
/** The most rows one address may ask for. */
export const MAX_TAB_ROWS = 1000;

/** How many rows an address asks for: whole steps of "Show more". */
export function tabRowsWanted(value: string): number {
  const rows = Number(value);
  return Number.isInteger(rows) && rows > TAB_ROWS_STEP ? Math.min(Math.ceil(rows / TAB_ROWS_STEP) * TAB_ROWS_STEP, MAX_TAB_ROWS) : TAB_ROWS_STEP;
}

/** The last page the lists of the record can be asked for. */
const MAX_TAB_PAGE = 10_000;

/** The page an address asks for; the first one when it names none that exists. */
export function tabPageWanted(value: string): number {
  const page = pageFromHash(value);
  return page <= MAX_TAB_PAGE ? page : 1;
}

/**
 * The filters of one tab of the device record, kept behind the tab in the
 * address (`#alerts&alertStatus=active`), so that a reload and a shared link
 * show the same rows. The keys stand in `TAB_FILTER_KEYS`. A value equal to its
 * default is not written.
 */
export function useTabFilters<Tab extends keyof typeof TAB_FILTER_KEYS>(
  tab: Tab,
  defaults: Record<(typeof TAB_FILTER_KEYS)[Tab][number], string>,
): [typeof defaults, (change: Partial<typeof defaults>) => void] {
  type T = typeof defaults;
  const fixed = useRef(defaults).current;
  const [filters, setFilters] = useHashState<T>(fixed, (hash) => {
    const { params } = parseHashGrammar(hash, [tab]);
    return Object.fromEntries(Object.entries<string>(fixed).map(([key, value]) => [key, params[key]?.[0] ?? value])) as T;
  });
  const change = useCallback((next: Partial<T>) => {
    setFilters((shown) => ({ ...shown, ...next }));
    const owned = Object.fromEntries(
      Object.entries(next as Record<string, string>).map(([key, value]) => [key, value && value !== (fixed as Record<string, string>)[key] ? [value] : null]),
    );
    const live = window.location.hash;
    const onTab = parseHashGrammar(live, [tab]).tab === tab;
    const hash = writeHashKeys(onTab ? live : `#${tab}`, owned, [tab]);
    replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
  }, [fixed, setFilters, tab]);
  return [filters, change];
}
