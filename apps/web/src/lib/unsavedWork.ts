import { pushUrl, seedRouterHistoryState, URL_CHANGE_EVENT } from './replaceUrl';
import { claimHashChange, claimSamePageHistory } from './samePageHistory';

/**
 * The one question before unsaved work on the page is lost: once for each
 * attempt to leave, however the person leaves and however many parts of the
 * page hold work. Mounted through `useUnsavedGuard`.
 *
 * Each way out is asked about before Astro's router hears of it: the router
 * answers a cancelled `astro:before-preparation` with a full page load, and
 * that raises the browser's own prompt as a second question.
 *
 * - Link: a click listener in the capture phase.
 * - Back and Forward: a claim that runs before every other popstate listener
 *   (`public/same-page-history.js`). A listener added here would run after the
 *   router's in Chromium, which calls the listeners on `window` in the order
 *   they were added, capture or not.
 * - `navigateTo` and the organization switch call `confirmLeave`.
 * - Closing the tab or a full load: the browser's prompt (`beforeunload`).
 * - Another hash, which leaves the page but may close a window or show another
 *   tab: `guardHashChange`, for the windows and the tabs that say so.
 */
export interface UnsavedWork {
  dirty: () => boolean;
  question: () => string;
}

// How long a confirmed Leave stays armed waiting for its navigation to start.
const LEAVING_GRACE_MS = 1000;
// How long the `beforeunload` of a mail or phone link may take to come. Chromium raises it inside the click.
const OTHER_PROGRAM_GRACE_MS = 500;

/** A history entry. `key` is the browser's name for it, and missing where it has no Navigation API. */
type HistoryEntry = { href: string; state: unknown; key: string | null };
type BrowserNavigation = {
  currentEntry: { key: string } | null;
  entries: () => { key: string }[];
  traverseTo: (key: string) => { committed: Promise<unknown>; finished: Promise<unknown> };
};

const browserNavigation = () => (window as { navigation?: BrowserNavigation }).navigation;

const currentEntry = (): HistoryEntry => ({
  href: document.URL,
  // jsdom has `undefined` here after a plain change of the hash, a browser null.
  state: history.state ?? null,
  key: browserNavigation()?.currentEntry?.key ?? null,
});
const samePage = (a: string, b: string) => a.split('#')[0] === b.split('#')[0];

const held: UnsavedWork[] = [];

/** The entry that the page stands on: at a popstate the address has already moved. */
let page: HistoryEntry | null = null;
/** The person chose Stay on Back or Forward, and the browser is on its way back to `page`: at once, or by this step at a time. */
let returning: boolean | 1 | -1 = false;

// Set once the person chose Leave, so the navigation that follows does not ask
// again. It is only good for that one navigation: if none follows (another
// handler cancels the click), it is cleared after
// LEAVING_GRACE_MS so the next real attempt to leave still asks (#12750). So it
// is when the navigation did start, but the page is still there after it.
let leaving = false;
let leavingTimer: ReturnType<typeof setTimeout> | undefined;
const setLeaving = (value: boolean) => {
  leaving = value;
  clearTimeout(leavingTimer);
  leavingTimer = value ? setTimeout(() => { leaving = false; }, LEAVING_GRACE_MS) : undefined;
};

// Set by a click on a mail or phone link. It opens another program and the page stays, but the browser
// raises `beforeunload` for it. That one passes; a navigation is still asked about, unlike with `leaving`.
let opensProgram = false;
let opensProgramTimer: ReturnType<typeof setTimeout> | undefined;
const setOpensProgram = (value: boolean) => {
  opensProgram = value;
  clearTimeout(opensProgramTimer);
  opensProgramTimer = value ? setTimeout(() => { opensProgram = false; }, OTHER_PROGRAM_GRACE_MS) : undefined;
};

/** Learns the address of the page on screen; a page may rewrite it without an event, so each render calls it. */
export function noteAddress(): void {
  if (!returning) page = currentEntry();
}

/**
 * Whether the page may go. Asks when work would be lost; true after Leave, and for the navigation that
 * follows. `hold`: other work comes before that navigation, so Leave stays good until `letLeaveExpire`.
 */
export function confirmLeave({ hold = false } = {}): boolean {
  if (!leaving) {
    const work = held.find((w) => w.dirty());
    if (!work) return true;
    setLeaving(window.confirm(work.question()));
  }
  if (hold) {
    clearTimeout(leavingTimer);
    leavingTimer = undefined;
  }
  return leaving;
}

/** The confirmed navigation is over, or left to the browser. A page that is still here asks again after a moment. */
export function letLeaveExpire(): void {
  if (leaving && leavingTimer === undefined) setLeaving(true);
}

function returnTo(entry: HistoryEntry, from: HistoryEntry): void {
  const navigation = browserNavigation();
  const listed = navigation?.entries().some(({ key }) => key === entry.key) ?? false;
  if (listed && from.key !== null) {
    returning = true;
    const { committed, finished } = navigation!.traverseTo(entry.key!);
    // Rejected when another step overtakes it; that step is asked about on its own.
    committed.catch(() => {});
    finished.catch(() => {});
  } else if (listed || from.key !== null) {
    // Firefox loses the entries ahead of the current one after some full loads. The one of the two
    // that it still lists is the earlier one, but not how far the other is from it.
    returning = listed ? -1 : 1;
    history.go(returning);
  } else {
    // Older Safari and Firefox. The router's own numbers (`history.state.index`) do not say how far
    // the entry is: a tab click makes an entry 0, and an entry that a page adds repeats a number.
    returning = false;
    history.pushState(entry.state, '', entry.href);
    noteAddress();
  }
}

/**
 * What another hash would close: a window, or the cards of a tab. It asks with
 * its own dialog, so its question comes after the step: the old address is put
 * back first, and `go` takes the step again. Mounted through `useDiscardGuard`.
 */
export interface HashWork {
  /** Whether the step from `current` to `next` (without `#`) loses something now. */
  loses: (next: string, current: string) => boolean;
  /** A request is on its way: the step is taken back without a question. */
  busy: () => boolean;
  ask: (go: () => void) => void;
}

/** The cards of a tab first, then the windows in the order in which they came to hold something: the last one lies on top. */
const overHash: HashWork[] = [];
const hashOf = (url: string) => url.split('#')[1] ?? '';
/** The hash whose change was answered, or that code of the page wrote: it passes once. */
let passing: string | null = null;
/** `passing` was answered by the person. False: a window is closing for it, and asks as long as it is there. */
let answered = false;
/** The answered step is on its way: `leaving` is good for it alone. */
let stepping = false;
/** The address of a step that was taken back at its `popstate`; its `hashchange` is still to come. */
let takenBack: string | null = null;
/** A hash that was written plainly: the browser says so at once with a `popstate`, and with the `hashchange` later. */
let written: string | null = null;

/** The step under way is one of a drawer (`shared/drawerBack.ts`), which came after an answer or loses nothing: from this address. */
let ownStepFrom: string | null = null;
/** The address that such a step came to; its `hashchange` is still to come. */
let ownStepTo: string | null = null;
export function ownStepStarts(): void { ownStepFrom = location.href; }
export function ownStepEnds(): void {
  ownStepTo = ownStepFrom !== null && overHash.length > 0 && hashOf(ownStepFrom) !== hashOf(location.href) ? location.href : null;
  ownStepFrom = null;
}

/** True: the step was taken back, and the topmost window asks. The ones below it are not asked. */
function takeBack(from: string, to: string, entry?: HistoryEntry): boolean {
  const next = hashOf(to);
  const current = hashOf(from);
  // The person chose Leave: what the page does on its way out is not another question.
  if (leaving || next === current || next === passing) return false;
  const losing = overHash.filter((work) => work.loses(next, current));
  const top = losing.at(-1);
  if (!top) return false;
  // A hash that was written plainly made an entry without the router's state.
  seedRouterHistoryState();
  // The browser stands on the entry of the new hash. The old address goes on
  // top of it as an entry of its own: written into this one, the next Back
  // would leave the page (#15860).
  if (entry?.state) {
    // With what the pages noted in its state, and not in that of the other entry.
    history.pushState(entry.state, '', from);
    noteAddress();
  } else {
    pushUrl(from);
  }
  if (!losing.some((work) => work.busy())) {
    top.ask(() => {
      passing = next;
      answered = true;
      // Without a hash on the address that it came to, the router loads the page again: answered as well.
      setLeaving(true);
      stepping = true;
      history.back();
    });
  }
  return true;
}

function onHashChange(event: HashChangeEvent): boolean {
  // A list that wrote its own filter says so with an event of its own, which names no address.
  if (!event.oldURL) return false;
  written = null;
  if (ownStepTo !== null && ownStepTo === event.newURL) {
    ownStepTo = null;
    return false;
  }
  ownStepTo = null;
  if (takenBack !== null && takenBack === event.newURL) {
    takenBack = null;
    return true;
  }
  takenBack = null;
  const handled = takeBack(event.oldURL, location.href);
  passing = null;
  // The page stays, unless the router loads it again: then `leaving` is held until that is over.
  if (stepping && leavingTimer !== undefined) setLeaving(false);
  stepping = false;
  return handled;
}

/** Code of the page changes the hash itself after it asked: the browser reports it later, and it is not asked about. */
export function passHashChange(hash: string): void {
  // With nothing to ask nobody hears the change, and the hash would pass at a later one.
  if (overHash.length === 0) return;
  passing = hash.replace(/^#/, '');
  answered = true;
}

/**
 * A window is asked to close. True: that was answered, as the step to another
 * hash that closes it was. Where the window's own link wrote the hash just now,
 * the question of the window is the only one, and the hash may come.
 */
export function closesForHash(): boolean {
  if (passing !== null && answered) return true;
  const wrote = page && samePage(page.href, location.href) && page.href !== location.href ? hashOf(location.href) : written;
  if (wrote !== null && overHash.length > 0) {
    passing = wrote;
    answered = false;
  }
  return false;
}

let releaseHashClaim = () => {};
/** Guards `work` against another hash until the returned function is called. `below`: it lies under every window. */
export function guardHashChange(work: HashWork, { below = false } = {}): () => void {
  if (below) overHash.unshift(work);
  else overHash.push(work);
  // A claim: before the page adopts the new hash, and what was typed is gone.
  if (overHash.length === 1) releaseHashClaim = claimHashChange(onHashChange);
  return () => {
    overHash.splice(overHash.indexOf(work), 1);
    if (overHash.length > 0) return;
    releaseHashClaim();
    passing = null;
    takenBack = null;
    written = null;
    ownStepTo = null;
    stepping = false;
  };
}

/** Back or Forward. True: handled here, no other listener sees the step. */
function onPopState(): boolean {
  const to = currentEntry();
  if (returning && page) {
    if (to.key !== null ? to.key === page.key : to.href === page.href) {
      returning = false;
      return true;
    }
    if (returning !== true) {
      history.go(returning);
      return true;
    }
  }
  if (ownStepFrom !== null) {
    page = to;
    return false;
  }
  if (!page || samePage(page.href, to.href)) {
    // Some pages show another record here already, before the `hashchange`. An entry
    // without a state is a plain write by code, which is asked about there.
    if (page && to.state !== null && takeBack(page.href, to.href, page)) {
      takenBack = to.href;
      return true;
    }
    // Only while somebody hears the `hashchange` that ends it: kept, it would speak for a window of later.
    if (overHash.length > 0 && page && to.state === null && page.href !== to.href) written = hashOf(to.href);
    page = to;
    return false;
  }
  if (confirmLeave()) return false;
  returnTo(page, to);
  return true;
}

function onClick(e: MouseEvent): void {
  setOpensProgram(false);
  if (leaving || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const link = e.target instanceof Element ? e.target.closest('a') : null;
  if (!link?.href || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
  if (link.protocol === 'mailto:' || link.protocol === 'tel:') {
    setOpensProgram(true);
    return;
  }
  if (link.href.includes('#') && samePage(link.href, location.href)) return; // in-page anchor
  if (confirmLeave()) return;
  e.preventDefault();
  e.stopPropagation();
}

/** Any other soft navigation, and the start of one that was confirmed. */
function onAstroNavigation(e: Event): void {
  setOpensProgram(false);
  // Held: the navigation did start, and a slow fetch that falls back to a full
  // page load must not raise a second, browser prompt.
  if (!confirmLeave({ hold: true })) e.preventDefault();
  // Back while the next page loads stops it, and this page stays.
  else (e as Event & { signal?: AbortSignal }).signal?.addEventListener('abort', letLeaveExpire, { once: true });
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (!leaving && !opensProgram && held.some((w) => w.dirty())) e.preventDefault();
  setOpensProgram(false);
  // A file that the browser downloads leaves the page here, and Back can restore it as it was.
  letLeaveExpire();
}

const pageIsGone = () => setLeaving(false);
/** The browser put this page back as it was, also a Leave that was still good. */
const onPageShow = (e: PageTransitionEvent) => {
  if (e.persisted) setLeaving(false);
};

let releaseClaim = () => {};
function listen(): void {
  noteAddress();
  releaseClaim = claimSamePageHistory(onPopState, { first: true });
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('hashchange', noteAddress);
  window.addEventListener(URL_CHANGE_EVENT, noteAddress);
  document.addEventListener('astro:before-preparation', onAstroNavigation);
  document.addEventListener('astro:after-swap', pageIsGone);
  document.addEventListener('click', onClick, true);
}
function stopListening(): void {
  releaseClaim();
  window.removeEventListener('beforeunload', onBeforeUnload);
  window.removeEventListener('pageshow', onPageShow);
  window.removeEventListener('hashchange', noteAddress);
  window.removeEventListener(URL_CHANGE_EVENT, noteAddress);
  document.removeEventListener('astro:before-preparation', onAstroNavigation);
  document.removeEventListener('astro:after-swap', pageIsGone);
  document.removeEventListener('click', onClick, true);
  setLeaving(false);
  setOpensProgram(false);
  returning = false;
  page = null;
}

/** Guards `work` until the returned function is called. */
export function guardUnsavedWork(work: UnsavedWork): () => void {
  if (held.push(work) === 1) listen();
  return () => {
    held.splice(held.indexOf(work), 1);
    if (held.length === 0) stopListening();
  };
}
