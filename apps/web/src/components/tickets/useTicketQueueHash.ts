// The ticket queue's view as its address holds it: the focused ticket, the
// queue tab, the sort, and the shared filter bar's filter and search.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useHashState } from '@/lib/useHashState';
import { claimSamePageHistory } from '@/lib/samePageHistory';
import { markHistoryEntry, pushUrl, replaceUrl, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { linkableFilter, unreadableValue } from '../shared/list/listFilterCodec';
import type { FilterBarState } from '../shared/filter/types';
import { normalizeTicketFilter } from './ticketFilterQuery';
import {
  DEFAULT_QUEUE_HASH, canonicalQueueHash, hashFor, isLiveTab, parseQueueHash, readStoredQueueTab, storeQueueTab,
  type QueueHash, type Tab,
} from './ticketsPageHash';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const SEARCH_DEBOUNCE_MS = 300;

/** Marks, in history.state, the entry `writeHash` pushed when a ticket was
 *  opened from the board: the entry before it is that board. Kept in the entry
 *  itself so it survives Back / Forward, a remount and a reload. */
const FOCUS_ENTRY_MARK = 'breezeTicketsFocus';
/** The view behind a ticket link, in the entry of that link (null: none). */
const LEFT_VIEW_MARK = 'breezeTicketsLeftView';
const entryState = (): Record<string, unknown> => (window.history.state as Record<string, unknown> | null) ?? {};
export const onFocusEntryFromBoard = (): boolean => entryState()[FOCUS_ENTRY_MARK] === true;

/** Whether the person has the tab; null while that is still being asked. */
export type TabAccess = Record<'review' | 'archived', boolean | null>;
export type HashPatch = Partial<QueueHash> & { push?: boolean };

type View = Pick<QueueHash, 'sort' | 'filter' | 'unreadableFilter' | 'search' | 'showMerged'>;
const viewOf = ({ sort, filter, unreadableFilter, showMerged }: QueueHash, search: string): View => ({ sort, filter, unreadableFilter, search, showMerged });
const namesView = ({ sort, filter, unreadableFilter, search, showMerged }: View): boolean =>
  sort !== 'triage' || filter !== null || unreadableFilter !== undefined || search !== '' || showMerged;

export function useTicketQueueHash({ routeTicketId, access }: { routeTicketId?: string; access: TabAccess }) {
  // One hook for the whole hash so an external change lands atomically (see QueueHash).
  const [queueHash, setQueueHash] = useHashState<QueueHash>(DEFAULT_QUEUE_HASH, parseQueueHash);
  // The route id stands in for the hash until the first in-page move, which
  // rewrites the URL to the canonical /tickets#<key>.
  const [routeFocus, setRouteFocus] = useState<string | null>(routeTicketId ?? null);
  const focusKey = queueHash.selection ?? routeFocus;

  // The tab last worked in: a hash that names none keeps it. /tickets/[id]
  // opens in the stored one, and the first list read waits for that.
  const [restTab, setRestTab] = useState<Tab>('open');
  const [routeReady, setRouteReady] = useState(!routeTicketId);
  useIsomorphicLayoutEffect(() => {
    if (!routeTicketId) return;
    const stored = readStoredQueueTab();
    if (stored) setRestTab(stored);
    setRouteReady(true);
  }, []);
  if (queueHash.queue && queueHash.queue !== restTab) setRestTab(queueHash.queue);
  const wanted = queueHash.queue ?? restTab;
  // A ticket opens over a live queue, whatever tab the link or the page is on;
  // a tab the person does not have is the open queue.
  const wantedAccess = isLiveTab(wanted) ? true : focusKey !== null ? false : access[wanted];
  const tab: Tab = wantedAccess === false ? 'open' : wanted;
  // Left for good, so the next link does not bring it back.
  if (wantedAccess === false && !queueHash.queue && restTab !== 'open') setRestTab('open');
  const tabReady = routeReady && wantedAccess !== null;

  // Text typed and not yet searched for. It belongs to the hash it was typed
  // over: one that arrives from elsewhere (Back, a link) wins over it.
  const [typed, setTyped] = useState<{ text: string; over: QueueHash } | null>(null);
  const searchText = typed?.over === queueHash ? typed.text : queueHash.search;

  // As of the latest write, so that two in a row each keep the other's change.
  const live = useRef({ hash: queueHash, focusKey, tab, searchText });
  live.current = { hash: queueHash, focusKey, tab, searchText };
  // This page's own path + query, kept current by writeHash: a popstate that
  // stays on it is a step between the board and a ticket opened from it.
  const pagePath = useRef<string | null>(null);
  useEffect(() => { pagePath.current = window.location.pathname + window.location.search; }, []);

  // A link that names only a ticket (a notice, a mail) replaces the address of
  // the board, or of the ticket open over it. The view that address held is what
  // going back returns to. A site is not kept: it resolves from the address, by
  // itself. The view is written into the link's own history entry, so Back,
  // Forward and a reload find the one that belongs to it.
  const leftBoard = useRef<View | null>(null);
  const written = useRef<QueueHash>(queueHash);
  const before = useRef({ hash: queueHash, view: viewOf(queueHash, searchText) });
  useIsomorphicLayoutEffect(() => {
    const from = before.current;
    before.current = { hash: queueHash, view: viewOf(queueHash, searchText) };
    if (from.hash === queueHash || written.current === queueHash) return;
    const known = entryState();
    if (queueHash.selection === null) leftBoard.current = null;
    // An entry this page has been on before, or whose own address was read again.
    else if (LEFT_VIEW_MARK in known || FOCUS_ENTRY_MARK in known) leftBoard.current = (known[LEFT_VIEW_MARK] as View | null | undefined) ?? null;
    else {
      const onlyTicket = !queueHash.queue && queueHash.siteId === undefined && !namesView(viewOf(queueHash, queueHash.search));
      if (!onlyTicket) leftBoard.current = null;
      else if (namesView(from.view)) leftBoard.current = from.view;
      // From one ticket to the next the view of the first stays; a board without one leaves none.
      else if (from.hash.selection === null) leftBoard.current = null;
      markHistoryEntry({ [LEFT_VIEW_MARK]: leftBoard.current });
    }
  }, [queueHash, searchText]);

  // Single writer for the hash: state and URL always move together. Omitted
  // fields keep their current values; a comment anchors only one navigation.
  // `push` adds a history entry (opening a ticket from the board); every other
  // write replaces the current one.
  const writeHash = useCallback(({ push, ...changes }: HashPatch) => {
    const now = live.current;
    const queue = changes.queue ?? (now.tab !== 'open' || now.hash.queue ? now.tab : undefined);
    const next: QueueHash = { ...now.hash, selection: now.focusKey, comment: null, search: now.searchText, ...changes, queue };
    live.current = { hash: next, focusKey: next.selection, tab: queue ?? 'open', searchText: next.search };
    written.current = next;
    const forgets = next.selection === null || changes.queue !== undefined;
    if (forgets) leftBoard.current = null;
    setRouteFocus(null);
    setRestTab(queue ?? 'open');
    setQueueHash(next);
    // From /tickets/[id] the first move lands on the canonical /tickets URL.
    const page = routeTicketId ? '/tickets' : window.location.pathname;
    const urlOf = (q: QueueHash) => `${page}${window.location.search}${hashFor(q)}`;
    if (push) {
      // Back returns to a board with the search as it was typed.
      if (now.searchText !== now.hash.search) replaceUrl(urlOf({ ...next, selection: now.focusKey }));
      pushUrl(urlOf(next), { [FOCUS_ENTRY_MARK]: true, ...(LEFT_VIEW_MARK in entryState() && { [LEFT_VIEW_MARK]: null }) });
    } else {
      replaceUrl(urlOf(next));
      if (forgets && LEFT_VIEW_MARK in entryState()) markHistoryEntry({ [LEFT_VIEW_MARK]: null });
    }
    pagePath.current = window.location.pathname + window.location.search;
  }, [setQueueHash, routeTicketId]);

  /** From the open ticket to its queue. */
  const closeTicket = useCallback(() => writeHash({ ...leftBoard.current, selection: null }), [writeHash]);

  // Old filter keys leave the URL once they are read, and a queue other than
  // Open enters it, so the address always names what is on screen.
  useIsomorphicLayoutEffect(() => {
    if (routeFocus !== null || !tabReady) return;
    const next = canonicalQueueHash(window.location.hash, tab === 'open' ? undefined : tab);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [queueHash, tab, tabReady, routeFocus]);

  // Back / Forward between the board and a ticket opened from it. Astro's
  // router would take the step for a navigation and, unless the location it
  // last moved to carries a hash, re-fetch and swap this page, remounting the
  // board without its row or scroll. Its listener runs before any an
  // island adds (Chromium: registration order), so the step is claimed
  // through the hook that runs before the router (lib/samePageHistory.ts).
  useEffect(() => claimSamePageHistory((e) => {
    // Leaving this page (another path or query) is the router's job.
    if (window.location.pathname + window.location.search !== pagePath.current) return false;
    setRouteFocus(null);
    setQueueHash(parseQueueHash(window.location.hash));
    // The sidebar mirrors the URL; its own popstate listener is skipped.
    window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
    // Entries without state (a plain hash assignment) the router ignores
    // anyway; leave those to every other listener.
    return e.state !== null;
  }), [setQueueHash]);

  const setTab = useCallback((next: Tab) => {
    if (isLiveTab(next)) storeQueueTab(next);
    writeHash({ queue: next });
  }, [writeHash]);

  // Searches 300ms after the last key; an empty box at once.
  const setSearch = useCallback((text: string) => {
    if (text === '') { writeHash({ search: '' }); return; }
    live.current = { ...live.current, searchText: text };
    setTyped({ text, over: live.current.hash });
  }, [writeHash]);
  useEffect(() => {
    if (searchText === queueHash.search) return;
    const id = setTimeout(() => writeHash({ comment: queueHash.comment }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [searchText, queueHash, writeHash]);

  const setFilter = useCallback<FilterBarState['setFilter']>((next, opts) => {
    const normal = normalizeTicketFilter(next);
    const unreadable = opts?.stored ? unreadableValue(normal) : null;
    writeHash(unreadable ? { filter: null, unreadableFilter: unreadable } : { filter: linkableFilter(normal), unreadableFilter: undefined });
  }, [writeHash]);
  const clearFilters = useCallback(() => writeHash({ filter: null, unreadableFilter: undefined, search: '' }), [writeHash]);

  // Site and tab: a condition being edited on one list is never applied to another.
  const listKey = `${tab} ${queueHash.siteId ?? ''}`;
  const { filter, unreadableFilter } = queueHash;
  const bar = useMemo<FilterBarState>(
    () => ({ filter, setFilter, search: searchText, setSearch, clearFilters, unreadable: unreadableFilter !== undefined, unreadableFilter, listKey }),
    [filter, setFilter, searchText, setSearch, clearFilters, unreadableFilter, listKey],
  );
  return { queueHash, focusKey, tab, tabReady, setTab, searchText, writeHash, closeTicket, bar };
}
