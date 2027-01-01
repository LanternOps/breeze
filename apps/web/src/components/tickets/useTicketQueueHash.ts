// The ticket queue's view as its address holds it: the focused ticket, the
// queue tab, the sort, and the shared filter bar's filter and search.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useHashState } from '@/lib/useHashState';
import { claimSamePageHistory } from '@/lib/samePageHistory';
import { markHistoryEntry, pushUrl, replaceUrl, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { encodeListFilter, linkableFilter, unreadableValue } from '../shared/list/listFilterCodec';
import type { FilterBarState } from '../shared/filter/types';
import { normalizeTicketFilter } from './ticketFilterQuery';
import {
  DEFAULT_QUEUE_HASH, canonicalQueueHash, hashFor, isLiveTab, parseQueueHash, readStoredQueueTab, storeQueueTab,
  type QueueHash, type Tab, type TicketTab,
} from './ticketsPageHash';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const SEARCH_DEBOUNCE_MS = 300;

/** Marks, in history.state, the entry `writeHash` pushed when a ticket was
 *  opened from the board: the entry before it is that board. Kept in the entry
 *  itself so it survives Back / Forward, a remount and a reload. */
const FOCUS_ENTRY_MARK = 'breezeTicketsFocus';
/** How many changes of the ticket's tab lie between that entry and this one. */
const TAB_STEPS_MARK = 'breezeTicketsTabSteps';
/** The view behind a ticket link, in the entry of that link (null: none). */
const LEFT_VIEW_MARK = 'breezeTicketsLeftView';
const entryState = (): Record<string, unknown> => (window.history.state as Record<string, unknown> | null) ?? {};
const tabSteps = (): number => {
  const steps = entryState()[TAB_STEPS_MARK];
  return typeof steps === 'number' ? steps : 0;
};
/** How many entries back the board is that the open ticket was opened from; 0 when it was opened by a link. */
const stepsToBoard = (): number => (entryState()[FOCUS_ENTRY_MARK] === true ? 1 + tabSteps() : 0);
const forgetSteps = () => markHistoryEntry({ [TAB_STEPS_MARK]: 0, [FOCUS_ENTRY_MARK]: false });
/** Whether the entry `steps` back can still be there: a browser keeps a limited number of them. */
const reaches = (steps: number): boolean => {
  const at = (window as { navigation?: { currentEntry?: { index: number } | null } }).navigation?.currentEntry?.index;
  return steps <= (at !== undefined && at >= 0 ? at : window.history.length - 1);
};
/**
 * After so many looks, 100 ms apart, the browser is not going back. Counted in
 * looks and not in time: a page that was busy for a second has not looked yet,
 * and the step that waited behind it arrives first.
 */
const LOOKS_FOR_STEP = 10;
interface Rewind {
  /** On the entry gone back to. */
  arrive: () => void;
  /** On the entry the page is still on. */
  giveUp: () => void;
  then: Array<() => void>;
  timer: ReturnType<typeof setInterval>;
}

/** Whether the person has the tab; null while that is still being asked. */
export type TabAccess = Record<'review' | 'archived', boolean | null>;
export type HashPatch = Partial<QueueHash> & { push?: boolean };

type View = Pick<QueueHash, 'sort' | 'filter' | 'unreadableFilter' | 'search' | 'showMerged' | 'page' | 'pageSize'>;
/** With a search that is not in the address yet, the page is none of its list. */
const viewOf = ({ search: searched, sort, filter, unreadableFilter, showMerged, page, pageSize }: QueueHash, search: string): View =>
  ({ sort, filter, unreadableFilter, search, showMerged, page: search === searched ? page : 1, pageSize });
const namesView = ({ sort, filter, unreadableFilter, search, showMerged, page, pageSize }: View): boolean =>
  sort !== 'triage' || filter !== null || unreadableFilter !== undefined || search !== '' || showMerged
  || page !== DEFAULT_QUEUE_HASH.page || pageSize !== DEFAULT_QUEUE_HASH.pageSize;
/** Which tickets, in which order: a page number belongs to one of these. */
const listOf = ({ queue = 'open', siteId, sort, filter, unreadableFilter, search, showMerged }: QueueHash): string =>
  JSON.stringify([queue, siteId, sort, encodeListFilter(filter), unreadableFilter, search, showMerged]);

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
  const before = useRef({ hash: queueHash, tab, view: viewOf(queueHash, searchText) });
  useIsomorphicLayoutEffect(() => {
    const from = before.current;
    before.current = { hash: queueHash, tab, view: viewOf(queueHash, searchText) };
    if (from.hash === queueHash || written.current === queueHash) return;
    // Without its site, or under another tab, the list that going back returns to has other pages.
    const view = from.hash.siteId === undefined && from.tab === tab ? from.view : { ...from.view, page: 1 };
    const known = entryState();
    if (queueHash.selection === null) leftBoard.current = null;
    // An entry this page has been on before, or whose own address was read again.
    else if (LEFT_VIEW_MARK in known || FOCUS_ENTRY_MARK in known) leftBoard.current = (known[LEFT_VIEW_MARK] as View | null | undefined) ?? null;
    else {
      const onlyTicket = !queueHash.queue && queueHash.siteId === undefined && !namesView(viewOf(queueHash, queueHash.search));
      if (!onlyTicket) leftBoard.current = null;
      else if (namesView(view)) leftBoard.current = view;
      // From one ticket to the next the view of the first stays; a board without one leaves none.
      else if (from.hash.selection === null) leftBoard.current = null;
      markHistoryEntry({ [LEFT_VIEW_MARK]: leftBoard.current });
    }
  }, [queueHash, searchText, tab]);

  // Going back is not done when `history.go` returns. What is written to the
  // address meanwhile waits here for the entry it is meant for.
  const rewinding = useRef<Rewind | null>(null);
  // Set from the press that leaves the open ticket until the board is there.
  const leaving = useRef(false);
  const whenSettled = useCallback((step: () => void) => {
    if (rewinding.current) rewinding.current.then.push(step);
    else step();
  }, []);
  const settle = useCallback((how: 'arrive' | 'giveUp') => {
    const step = rewinding.current;
    if (!step) return;
    clearInterval(step.timer);
    rewinding.current = null;
    step[how]();
    // One of them can go back again; those after it then wait for that.
    step.then.forEach(whenSettled);
  }, [whenSettled]);
  const rewind = useCallback((steps: number, arrive: () => void, giveUp: () => void) => {
    let looks = 0;
    const timer = setInterval(() => { if (++looks === LOOKS_FOR_STEP) settle('giveUp'); }, 100);
    rewinding.current = { arrive, giveUp, then: [], timer };
    if (steps === 1) window.history.back();
    else window.history.go(-steps);
  }, [settle]);
  useEffect(() => () => {
    if (rewinding.current) clearInterval(rewinding.current.timer);
    rewinding.current = null;
    leaving.current = false;
  }, []);
  /** Runs `write` on the entry the open ticket began with, before the changes of its tab. */
  const onFirstEntry = useCallback((write: () => void) => {
    const steps = tabSteps();
    // The entries before this one cannot be counted any more: it starts with none.
    const here = () => { write(); forgetSteps(); };
    if (steps === 0) write();
    else if (reaches(steps)) rewind(steps, write, here);
    else here();
  }, [rewind]);

  // Single writer for the hash: state and URL always move together. Omitted
  // fields keep their current values; a comment anchors only one navigation.
  // `push` adds a history entry (opening a ticket from the board, a change of
  // the ticket's tab); every other write replaces the current one, and one that
  // leaves the ticket replaces the entry the ticket began with, so that Back
  // never walks through the tabs of the tickets seen.
  const writeHash = useCallback(function write({ push, ...changes }: HashPatch): void {
    if (leaving.current) {
      // The person left the ticket: a press on it that came after has nothing to act on.
      if (!push && !('selection' in changes)) whenSettled(() => write(changes));
      return;
    }
    const now = live.current;
    const here: QueueHash = { ...now.hash, selection: now.focusKey, search: now.searchText, queue: now.tab, action: undefined };
    const next: QueueHash = { ...here, comment: null, ...changes };
    // The page in the address is one of the list on screen, not of the one that a
    // typed search or a change is about to bring.
    const shown = listOf({ ...now.hash, queue: now.tab });
    if (listOf(here) !== shown) here.page = 1;
    if (listOf(next) !== shown && (changes.page === undefined || (changes.search === undefined && here.search !== now.hash.search))) next.page = 1;
    // A page is never named without its tab: Back to such an entry would show that page of the tab last worked in.
    const queue = changes.queue ?? (now.tab !== 'open' || now.hash.queue || here.page > 1 || next.page > 1 ? now.tab : undefined);
    here.queue = queue;
    next.queue = queue;
    // Another ticket starts at its conversation.
    const sameTicket = next.selection !== null && next.selection === now.focusKey;
    if (!sameTicket) delete next.ticketTab;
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
    const toAddress = () => {
      if (push) {
        // Back returns to the search as it was typed, and from a tab of
        // /tickets/[id] to an entry of this page, not to a page to load.
        if (now.searchText !== now.hash.search || window.location.pathname !== page) replaceUrl(urlOf(here));
        pushUrl(urlOf(next), sameTicket
          ? { [TAB_STEPS_MARK]: tabSteps() + 1 }
          : { [FOCUS_ENTRY_MARK]: true, ...(TAB_STEPS_MARK in entryState() && { [TAB_STEPS_MARK]: 0 }), ...(LEFT_VIEW_MARK in entryState() && { [LEFT_VIEW_MARK]: null }) });
      } else {
        replaceUrl(urlOf(next));
        if (forgets && LEFT_VIEW_MARK in entryState()) markHistoryEntry({ [LEFT_VIEW_MARK]: null });
      }
      pagePath.current = window.location.pathname + window.location.search;
    };
    whenSettled(() => (push || sameTicket ? toAddress() : onFirstEntry(toAddress)));
  }, [setQueueHash, routeTicketId, whenSettled, onFirstEntry]);

  /** What the link asked for was read: out of the address, so that a reload or a copied link does not ask again. */
  const actionTaken = useCallback(() => whenSettled(() => {
    const { action: _taken, ...next } = live.current.hash;
    live.current = { ...live.current, hash: next };
    written.current = next;
    setQueueHash(next);
    replaceUrl(window.location.pathname + window.location.search + hashFor(next));
  }), [setQueueHash, whenSettled]);

  /** A tab of the open ticket. Each change is a history entry, as on every record: Back undoes it. */
  const setTicketTab = useCallback((next: TicketTab) => {
    if (next === (live.current.hash.ticketTab ?? 'conversation')) return;
    writeHash({ ticketTab: next === 'details' ? next : undefined, push: true });
  }, [writeHash]);

  /** From the open ticket to its queue, in place. */
  const closeTicket = useCallback(() => writeHash({ ...leftBoard.current, selection: null }), [writeHash]);

  /** From the open ticket back to the board it was opened from. Without one in the history, in place. */
  const backToBoard = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    whenSettled(() => {
      const inPlace = () => { leaving.current = false; closeTicket(); };
      // The entry openFocus pushed, and those of the ticket's tabs on it (the
      // popstate claim shows the board), so Esc, Back and Forward agree. The
      // marks are read from the entry, so they hold after Back then Forward too.
      const steps = stepsToBoard();
      if (steps === 0 || !reaches(steps)) inPlace();
      else rewind(steps, () => { leaving.current = false; }, () => { forgetSteps(); inPlace(); });
    });
  }, [whenSettled, rewind, closeTicket]);

  // Old filter keys leave the URL once they are read, and a queue other than
  // Open enters it, so the address always names what is on screen.
  useIsomorphicLayoutEffect(() => {
    if (routeFocus !== null || !tabReady) return;
    const next = canonicalQueueHash(window.location.hash, tab === 'open' && queueHash.page === 1 ? undefined : tab);
    if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
  }, [queueHash, tab, tabReady, routeFocus]);

  // Back / Forward between the board and a ticket opened from it. Astro's
  // router would take the step for a navigation and, unless the location it
  // last moved to carries a hash, re-fetch and swap this page, remounting the
  // board without its row or scroll. Its listener runs before any an
  // island adds (Chromium: registration order), so the step is claimed
  // through the hook that runs before the router (lib/samePageHistory.ts).
  useEffect(() => claimSamePageHistory((e) => {
    // The step back that `onFirstEntry` asked for: the page shows what comes next already.
    if (rewinding.current && !leaving.current) { settle('arrive'); return e.state !== null; }
    // Leaving this page (another path or query) is the router's job.
    if (window.location.pathname + window.location.search !== pagePath.current) return false;
    const hash = parseQueueHash(window.location.hash);
    setRouteFocus(null);
    setQueueHash(hash);
    // What waited for this entry is written over what the entry holds.
    if (rewinding.current) live.current = { ...live.current, hash, focusKey: hash.selection, searchText: hash.search };
    settle('arrive');
    // The sidebar mirrors the URL; its own popstate listener is skipped.
    window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
    // Entries without state (a plain hash assignment) the router ignores
    // anyway; leave those to every other listener.
    return e.state !== null;
  }), [setQueueHash, settle]);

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
  return { queueHash, focusKey, tab, tabReady, setTab, searchText, writeHash, actionTaken, setTicketTab, closeTicket, backToBoard, bar };
}
